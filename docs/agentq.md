# agentq

`agentq` turns GitHub issues into reviewable coding-agent runs. Local mode and
orchestrator mode share one SQLite task store: local mode opens the database
in-process, orchestrator mode reaches it over HTTP for multiple workers. Both
reuse the repository's quota-aware model resolver.

## Requirements

- Node.js 22.19+
- git
- GitHub CLI (`gh`) authenticated for issue/repository discovery and issue enqueue
- `pi` on `PATH` (see below); a full `npm ci` supplies one as
  `node_modules/.bin/pi`

Node 22.19+ comes from the declared floor in `package.json` `engines.node`,
which holds for both install modes. Only the full-install graph supplies the
reason for that number: a full `npm ci` is the only install that pulls the Pi
SDK (`@earendil-works/pi-coding-agent` 0.84.1), which declares `>=22.19.0`. The
SDK is a development dependency because only the opt-in CUA feedback executor
imports it. A full `npm ci` also puts the pinned `pi` in `node_modules/.bin`,
which is a different install from a `pi` you installed yourself.

`npm ci --omit=dev` installs the runtime dependencies only: the provider usage
fetcher behind standard quota collection, `tokscale`, and the dashboard and
queue packages. The SDK is absent there, so CUA feedback needs a full checkout
install.

`pi-task.sh` runs bare `pi`, so dispatch starts whichever `pi` the environment
resolves on `PATH`. An `npm run` script has `node_modules/.bin` prepended to
`PATH`, so `npm run agentq` reaches a full install's pinned binary; a direct
`node bin/agentq.js`, an installed `agentq`, or the MCP server uses the
effective `PATH`.

Jules execution additionally requires `JULES_API_KEY` and a repository connected
to the Jules GitHub app. Runnables with `"harness": "claude"` require the Claude
Code CLI (`claude`, 2.1+) on `PATH` and a logged-in Claude subscription.

## Home directory

The checkout holds code, the method's defaults and examples. Everything personal
lives in `AGENTQ_HOME`, outside the repository:

```text
$AGENTQ_HOME/                       # default: ${XDG_CONFIG_HOME:-~/.config}/agentq
├── config/
│   ├── roi.config.json             # your subscriptions, fees, model coverage, path maps, aliases
│   ├── runnables.json              # the model paths you can run
│   └── execution-paths.json        # machine/harness inventory
└── data/
    ├── orchestrator.sqlite         # the task queue (+ worktrees, logs)
    ├── quota.json, pricing.json    # collected snapshots
    ├── roi-output.json             # scored models and economics
    ├── roi-dashboard.html          # generated dashboard
    ├── benchmark-inputs.json       # benchmark registry
    ├── usage-imports/<host>.json   # per-machine usage bundles
    ├── snapshots/<date>.json       # daily trend history
    └── ccagg-*.csv                 # exports
```

```bash
agentq home            # print the resolved home and which config files exist
agentq home init       # create config/ + data/ and copy @juanbenjumea/roi-tracker/examples/home/config
agentq home init --force   # overwrite existing config files with the examples
```

`agentq home init` seeds `@juanbenjumea/roi-tracker/examples/home/config/`, which contains fictional
subscriptions and path maps — edit them to describe your own setup. The score
weights, tier thresholds, partition maps and Claude job permissions are the
method, tracked in `config/defaults/`, and are merged underneath your setup
(objects merge recursively; arrays and scalars in your file replace the default).

Precedence for every runtime path:

1. an explicit option (`--db`, `--quota`, `--config`, …);
2. the file's environment variable (`AGENTQ_DB`, `AGENTQ_QUOTA`,
   `AGENTQ_ROI_CONFIG`, `AGENTQ_ROI_OUTPUT`, `AGENTQ_AA_SNAPSHOT`,
   `AGENTQ_BENCHMARK_INPUTS`, `AGENTQ_VALUES_INPUTS`, `AGENTQ_GOLDEN`,
   `AGENTQ_WORKER_DIR`, `AGENTQ_ORCHESTRATOR_DB`, `ORCHESTRATOR_DB`);
3. the home directory.

Nothing falls back to the checkout, so a fresh clone cannot read someone else's
data. A test enforces this for `src/` and `bin/`.

The same order applies to the setup a *run* is attributed against: routing and
the path-outcome row it writes read one config, so an `AGENTQ_ROI_CONFIG`
run charges its attempts to the paths it actually routed by.

## Interactive use

```bash
npm run agentq
```

The menu discovers local clones, lists open issues and pull requests, remembers
the last repository, and shows model/quota impact before enqueueing.

## Scriptable local queue

```bash
# Enqueue an issue you authored or otherwise trust
npm run agentq -- enqueue \
  --repo /path/to/repo \
  --issue 42 \
  --model auto \
  --trusted

# Or enqueue a local Markdown spec (exactly one of --issue / --spec)
npm run agentq -- enqueue \
  --repo /path/to/repo \
  --spec ./specs/dry-run.md \
  --model auto \
  --tier big \
  --trusted

# Run one job or drain every ready job
npm run agentq -- run-next --verify 'npm test'
npm run agentq -- drain --verify 'npm test'

# Run one specific task (id or unique prefix), e.g. from a dispatcher
npm run agentq -- run --id 3f2a8c1e --model auto --verify 'npm test'

npm run agentq -- status
npm run agentq -- show --id 3f2a8c1e
npm run agentq -- requeue --id 3f2a8c1e --model auto
npm run agentq -- prune
```

Run `npm run agentq -- --help` for the complete command surface.

Task ids are UUIDs. Every `--id` (and `--depends-on`) accepts a full id or a
unique prefix of at least six characters; an ambiguous prefix is an error that
lists the matches.

### Enqueueing a local spec

```bash
npm run agentq -- enqueue --repo /path/to/repo --spec FILE [--model MODEL] \
  [--tier small|medium|big] [--base BRANCH] [--depends-on ID[,ID...]] \
  [--trusted] [--commit|--no-commit] [--commit-author "Name <email>"] [--json]
```

`--spec` and `--issue` are mutually exclusive; exactly one is required. The file
is read at enqueue time, so the task runs the text you queued even if the file
changes later. `--tier` is stored in `routing_policy` as `{ tier }`, which
dispatch, the `model-chosen` event and `review_task` all read back. `--trusted`
keeps its meaning: the CLI is the owner. MCP is never trusted.

A spec task has no issue number; `status` names it `spec: <title> (<file>)`.
`run --id` accepts a spec task with the default worker kind. `run-next` and
`drain` claim one kind at a time, so a spec queue is drained with
`--kind spec`.

### Commit policy

Every task carries a commit policy, stored as `execution_policy` on the task
(`{ commit: "agent" | "none", author: { name, email } | null }`). It is the
orchestrator's choice of how to run the task, like the tier — not part of the
pinned input or its digest — and `requeue` keeps it.

- `--commit` (the agent commits as it goes) and `--no-commit` (leave everything
  uncommitted in the working tree for review) are mutually exclusive. The
  default is `--no-commit` for `--spec` tasks and `--commit` for `--issue`
  tasks, so the current issue behaviour is unchanged.
- `--commit-author "Name <email>"` sets the git identity the agent commits
  under. The value is parsed strictly and a malformed value is refused.
- When no author is stored on the task, the runner falls back to the target
  repo's `agentq.commitAuthor` git config, in `Name <email>` form. Set it once
  per repo with plain git config — a noreply identity keeps the owner's
  private email out of pushed branches:

  ```bash
  git config agentq.commitAuthor "agentq <bot-noreply@example.com>"
  ```

  With neither, the repo's normal identity applies, as today.
- In `none` mode the executor tells the agent "Do NOT commit. Leave all
  changes uncommitted in the working tree for review." and the end-of-run
  diagnostic shows `git status --short` and `git diff --stat` instead of
  `BASE..HEAD`. If the agent commits anyway, the executor prints a warning and
  records `unexpectedCommits` in the result file.
- MCP `enqueue_task` accepts an optional `commit` (`agent`|`none`) with the
  same defaults by kind, but no author: a caller must not choose the identity
  commits are made under.

One end-to-end flow:

```bash
cat > /tmp/dry-run.md <<'EOF'
# Add a --dry-run flag to the exporter

Print what would be written without touching the output file.
EOF

npm run agentq -- enqueue --repo /path/to/repo --spec /tmp/dry-run.md \
  --model auto --tier medium --trusted
# → enqueued #3f2a8c1e

npm run agentq -- run --id 3f2a8c1e --verify 'npm test'

npm run agentq -- review add --task 3f2a8c1e \
  --model opencode-go/deepseek-v4-flash --tier medium --verdict accepted
```

### Running one specific task

```bash
npm run agentq -- run --id 3f2a8c1e [--model MODEL|auto] [--tier T] \
  [--executor PATH] [--verify CMD] [--setup CMD] [--sandbox PATH | --cua] \
  [--allow-untrusted] [--retry N] [--json]
```

`run --id` claims exactly that task instead of the next one, so a dispatcher
(the MCP `dispatch_task` tool, a script, or a human) can hand a specific task to
a worker. Everything else is `run-next`: the same executor selection, admission
gate, verification and retries.

Exit codes: `0` success, the executor's exit code on failure, `1` for an
unverified run or an unusable request (unknown id, a task that is not
`pending`), `2` when a gate refused the task, and `3` when the queue was busy
(another process held the SQLite write lock) so nothing was claimed. Exit `3`
is retryable; `2` is not (fix the cause first). A busy queue is reported as `3`
both when the claim hits the lock and when opening the queue already does
(WAL mode and schema init are writes).

Every gate is a refusal: the task stays `pending` with no state change and the
reason is printed. That covers admission, a task of a different kind than this
worker claims (`--kind`), human approval still pending (a task this machine did
not enqueue itself), dependencies that have not succeeded, a spent attempt
budget (`attempts >= max_attempts` on a task this machine does not own), and a
provider rate limit with no lease available. The approval, dependency,
attempt-budget and rate-limit decisions run inside the claim transaction
(`claimTaskById`), so a concurrent approval, completion or lease release is
never missed. A task that is not `pending` is an error, not an idle queue,
because the caller named it.

`--model` overrides the stored model for this claim only (the same
`modelOverride` the orchestrator worker applies), and `auto` is routed through
the routing core before the claim, so the audit row records the concrete model
that ran. When the override replaces a different stored model, the `claimed`
task event keeps `previous_model` and `previous_provider` alongside it.

Every claim by `run --id`, `run-next` or `drain` also records a
`model-chosen` event for that claim — `{ model, tier, chosenBy, roles,
dataSharing }`, the same shape `dispatch_task` writes. `chosenBy` is `caller`
when `--model` named the model (and it is not `auto`), `pinned` when the
task's stored model was used as-is, and `auto` when the routing core picked
it. `roles` are the model's shortlist roles from that routing decision (`[]`
when nothing was routed), and `dataSharing` comes from the same decision. A
retry that re-resolves writes another event: it is a new decision.
`agentq show --id` lists them newest last; `review_task` reads the latest.

`--worker-id` (or `AGENTQ_WORKER_ID`) names the local claim identity (default `local-<host>-<pid>`).
Only two shapes are accepted in local mode: `local-<host>-<pid>` and
`local-<host>-dispatch-<pid>`; anything else is a usage error (exit `2`). The
MCP dispatcher passes the second shape, which is how the dispatch concurrency
cap counts its claims from the queue for this host and how `recover` still
recognises a crashed dispatch worker.

`run --id` is local-queue only: `--source orchestrator` has no claim-by-id
endpoint, so it is refused rather than silently running a different task.

### Task sources and pinned inputs

A task's input is pinned at enqueue time, whatever its source. One capture
produces a generic snapshot, and the queue keeps it in `prompt`:

```json
{
  "type": "agentq.task-input/v1",
  "source": "github | file | inline",
  "ref": "42 | /abs/path/spec.md | null",
  "title": "...",
  "body": "...",
  "url": "https://github.com/owner/repo/issues/42 | null",
  "capturedAt": "2026-11-10T00:00:00.000Z",
  "sha256": "..."
}
```

`sha256` covers the canonical JSON of every other field (the same digest helper
the older issue snapshot used). Execution and retries use the stored snapshot,
never the live source.

| source | `ref` | captured by |
| --- | --- | --- |
| `github` | issue number, as a string | one bounded `gh issue view` request (number, title, body, URL, update time) |
| `file` | absolute file path | `enqueue --spec FILE`, read as UTF-8 now |
| `inline` | `null` | MCP `enqueue_task` kind `spec`, with `title` and `body` |

The file adapter takes the title from the first `# ` heading, else the file
name, and the whole file as the body. A missing, empty or oversized spec (over
512 KiB) is refused with a one-line error and nothing is enqueued. Editing the
file afterwards changes nothing; changed requirements need a new task.

Rows written by older agentq (`agentq.github-issue-input`) are converted at
read time in one place and keep validating and running. The conversion is not a
compatibility layer spread across call sites: `src/core/task-input.js` owns it.

A failed capture creates no job.

`requeue` retains the original input. For changed requirements, enqueue a new job;
there is no implicit refresh. Local jobs without a valid snapshot remain visible
as blocked with an input error. Selection skips them so independent valid jobs
can continue. Orchestrator workers terminally fail invalid claimed tasks
without retries; approval-gated legacy jobs cannot be approved. Review them and
enqueue replacement jobs explicitly, including replacement dependencies where
needed. No old inputs or dependency links are automatically rewritten or deleted.

The CLI captures on the enqueueing machine. Dashboard/API issue creation without
an input snapshot captures on the server, which therefore needs `gh` access and
an accessible repository directory locally. Server captures are asynchronous and
limited to four concurrent requests; a busy server returns 503 without creating
a task. A client may instead send a snapshot from `src/core/task-input.js` as
`JSON.stringify(snapshot)` in `prompt`; the server validates it without
refetching. Pinned input cannot be patched in place, even before approval.
Approval and completion records identify the snapshot digest.
For dashboard issue jobs, leave Prompt blank and keep requirements in the issue;
Prompt remains available for non-issue tasks.

Executors receive a third `--agentq-pinned-input` argument and the canonical
generic snapshot on stdin, with `AGENTQ_PINNED_INPUT=1` and
`AGENTQ_INPUT_SHA256`. The first argument is the issue number for a GitHub task
and the task id for a spec task (the executor derives its worktree slug from the
pinned title). Sandbox wrappers must forward arguments, stdin, these non-secret
input variables, `AGENTQ_WORKTREE`, `AGENTQ_RESULT`, and `BASE_BRANCH`
unchanged. The queued-mode argument prevents a stripped environment from falling
back to a live fetch. Unavailable or corrupt transport fails without a host
fallback. Custom executors must consume this contract too. Direct, supervised
standalone scripts (`pi-task.sh <issue-number> <model>`) still fetch current
issue text once per invocation.

Snapshots contain the full task text: keep queue state private. The digest is a
snapshot identity, not an authentication signature or a replacement for the
separate approval and execution-trust gates.

### Durable state

The queue is one SQLite database, `$AGENTQ_HOME/data/orchestrator.sqlite` by default — the
same file the orchestrator, the dashboard and the MCP server read. `--db PATH`
(or `AGENTQ_DB`) names a different file. Local mode calls the task functions
directly; `--source orchestrator` uses the HTTP API over the same schema. One
queue, two access modes.

`tasks` and `task_events` are the audit trail (one row per transition), so
`sqlite3 "$AGENTQ_HOME/data/orchestrator.sqlite" 'select * from task_events'` replaces the old
`jq`-over-JSONL workflow. Logs and worktrees are kept under
`$AGENTQ_HOME/data/logs/` and `$AGENTQ_HOME/data/worktrees/`.

A legacy JSONL log is no longer a queue. Import it once:

```bash
npm run agentq -- import-log --log data/agentq.log
```

The import is a one-shot migration, not a sync: an id that already exists is
left completely untouched and counted as `skipped` (a row created by another
producer is also reported as a collision). It keeps the original task ids and
the legacy completion record (worktree, branch, exit code, session, log,
verification), so prune can still find imported worktrees. Pointing `--db` at a
`.log` file, or at a file whose contents are JSONL, fails with that
instruction.

For git repositories, each job gets:

```text
branch:   agentq/job-<task-id>
worktree: <queue-directory>/worktrees/job-<task-id>
```

Completed worktrees remain for review. `prune` reclaims files only: it removes
finished jobs' worktrees/branches, records a `pruned` task event with what was
removed or skipped, and never deletes task rows or usage (age-based row cleanup
stays with the orchestrator's `pruneCompletedTasks`). Without `--force` it
refuses to discard an uncommitted worktree; a worktree or branch it cannot
prove is job-owned is reported and left for manual deletion.

## Trust boundary

An issue body becomes an agent prompt, and `pi` can execute shell commands with
the current user's permissions. Jobs therefore default to untrusted.

Choose one explicit execution boundary:

```bash
# Trusted issue text
npm run agentq -- enqueue ... --trusted

# Untrusted issue through a wrapper you control
npm run agentq -- run-next --sandbox /usr/local/bin/agentq-sandbox

# Supervised one-off override
npm run agentq -- run-next --allow-untrusted
```

A sandbox wrapper receives:

```text
sandbox <executor> <issue-number> <provider/model> --agentq-pinned-input
# Issue snapshot JSON is supplied on stdin; preserve the input environment above.
# Feedback tasks instead receive <task-id> <provider/model> and their prompt on stdin.
# When --verify is also set, verification uses the same wrapper:
sandbox sh -c <verification-command>
```

The wrapper must forward the environment unchanged, including `AGENTQ_RESULT`:
that path is how the executor reports its result back to agentq, and a wrapper
that drops it makes the run's metadata unknown (see the executor contract
below). It needs write access to that one per-attempt result directory only —
mount the log directory read-only and the result directory writable, so a
compromised run cannot rewrite earlier attempts' results or the job logs.

Workers claim one task kind at a time (`--kind`, default `github_issue`);
orchestrator workers register only that capability. Feedback workers use
`--executor` for a custom executor or `--cua` for the built-in CUA executor;
orchestrator workers also require `--model` before the queue is contacted. The selected model is applied only when claiming an eligible
feedback task with no model set; `--model auto` also resolves server-side
through the routing core. Approval still gates the claim, and an unapproved task
remains unchanged.
The feedback prompt is forwarded as stdin rather than placed in process
arguments. This is transport, not a sandbox: feedback is always treated as
untrusted and requires a verified `--sandbox` wrapper, the opt-in `--cua` mode
below, or a deliberate `--allow-untrusted` override. Feedback executors must
work inside `AGENTQ_WORKTREE` rather than creating standalone worktrees.

### CUA feedback pilot

`--cua` selects AgentQ's dedicated host-Pi/guest-VM executor. It is feedback-only
and cannot be combined with `--sandbox` or `--executor`:

```bash
AGENTQ_CUA_INTEGRATION_ROOT=/path/to/reviewed/pi-durable \
CUA_HOME=/path/to/local/cua-home \
npm run agentq -- --source orchestrator --kind feedback drain --model auto --cua --verify 'npm test'
```

Configure `AGENTQ_CUA_INTEGRATION_ROOT` to an already-installed, reviewed local
Pi Durable CUA integration and `CUA_HOME` to the local CUA runtime state.
Optionally set `AGENTQ_PI_AGENT_DIR` to select an existing Pi profile; otherwise
the SDK uses its default agent directory. The executor imports the pinned Pi SDK
on the host at run time, so it needs a full checkout `npm ci`; under
`npm ci --omit=dev` that import is missing and the job exits nonzero with the
executor's generic failure message, which does not name the missing package.
The executor creates a uniquely named local QEMU VM from
`ghcr.io/trycua/linux:24.04` by default (override with `AGENTQ_CUA_IMAGE`), with
guest networking disabled, no published ports/services, a 24-hour deletion
backstop, and explicit cleanup.
It sends only clean tracked `HEAD` source (never `.git`, dotenv/auth files, or
host user config) and, when present and manifest-matched, the repository's
existing `node_modules` tree. No package install or network access occurs in
the guest. The host Pi SDK uses the existing Pi credential store; the guest
never receives credentials or host filesystem/shell tools. Model-provider
requests still originate from the host.

`--verify` runs inside that same VM. A failed check retains the patch in the
AgentQ worktree but records the job as `unverified`; it never falls back to a
host-side command. The VM produces a patch that is path-checked, rejects
symlinks and sensitive config targets, and is applied (not staged or committed)
to the host job worktree. If no matching local `node_modules` is available,
the agent can still edit, but project checks may be unavailable.

This is a pilot integration, not an approval shortcut. It has not been deployed
as a worker or used to claim/run any queued feedback task. `--cua` does not
approve tasks; an orchestrator task must still pass its separate human approval
gate.

Both invocations run in the job worktree. The wrapper must support both forms;
refusing verification records the job as `unverified`, without a host fallback.
It should remove secrets, restrict the filesystem and network, then `exec "$@"`.
The trust gate is intentionally inconvenient to bypass unattended.

Two separate mechanisms gate a job, and **approval does not lift the trust
gate**:

- **Approval** is a human checkpoint on the queue: a task with
  `approval_required` is not *claimable* by an HTTP worker until approved. It
  says nothing about how the job will execute. An untrusted CLI enqueue is
  stored with `approval_required: 1`; the local CLI may still run it (enqueueing
  on this machine is the human act), which is what keeps an orchestrator worker
  from claiming it and failing it on the trust gate. That local exemption keys
  on the task's `source`, so the sources agentq writes itself (`cli`, `mcp`,
  `agentq`) are reserved: `POST /api/tasks` rejects them with 400 and the MCP
  server always forces `mcp`, so no HTTP client can mint a locally-owned task.
  The full creation contract, including the fields that route accepts and the
  trust boundary it keeps, is in [Creating a task](#creating-a-task).
- **The trust gate** (execution time, both backends) is what protects the
  machine: a job runs bare only if it was enqueued `--trusted`, or the worker
  passes `--sandbox`, `--cua`, or `--allow-untrusted`. An approved but untrusted job is
  still refused at execution time — approval and trust are independent.

The orchestrator has a single credential (`AUTH_TOKEN`): anyone who holds it
can create, approve, and claim, so the token is the trust boundary for the
queue API. It travels in an `Authorization: Bearer` header, never in a URL —
the dashboard's event stream included (see [The dashboard
session](#the-dashboard-session)). `trust_level` on a task is an assertion by
its creator under that token, not a server-verified identity. Likewise, the
interactive menu asks whether the issue comes from a public repo and defaults
to *untrusted*; a trusted run requires an explicit answer. The CLI and
programmatic enqueue also default to *untrusted*.

Pruning retains terminal prerequisites while they have unfinished dependents.
Automatic cleanup skips them; explicit deletion refuses them. This preserves
failed dependency outcomes instead of silently unblocking downstream tasks.

Prune also never auto-deletes a branch it cannot prove is job-owned: the
worktree/branch values come from the executor's result file, so a branch is deleted only
if the job's worktree still has it checked out, or the worktree is gone and
the name is in the `pi/` namespace. Unprovable branches are reported in the
prune output and left for manual deletion.

## Refusals

Admission is the claim's candidate filter: a job this worker may not run stays
pending with no state change at all. That is not an empty queue, so the CLI
says why:

```text
$ npm run agentq -- run-next
job 3f2a8c1e: Refusing untrusted job #3f2a8c1e-... without --sandbox or --allow-untrusted. ...
```

`run-next` exits 2 when nothing was claimed but something was refused; `drain`
reports the same list and exits 2 when it ran nothing. `--json` output includes
`refused: [{ id, reason }]`. The interactive menu prints the reasons instead of
"no pending jobs".

A refusal that only becomes visible after the claim (a tampered or mutated row,
or a model whose harness/mode cannot run here) is terminal, exactly as on the
orchestrator: the claim is released and the task ends `failed` with the reason
in its result, so a drain moves on to the next task instead of re-claiming and
re-refusing the same head-of-queue job. `requeue` starts it again once the cause
is fixed. Transient interruptions still re-pend.

## Executor result contract (AGENTQ_RESULT)

A run's metadata does not come from stdout. The executor's output echoes the
issue body and the model's own text, so it is kept as the human log only.
Instead agentq creates one result directory per attempt under the job's log
directory and passes the file inside it as `AGENTQ_RESULT`:

```text
<queue>/logs/agentq-result-<task-id>-<attempt-id>-<random>/result.json
```

The directory is created with `mkdtemp` and mode `0700`, so it is unique per
attempt, empty by construction, not derivable from sibling file names, and
readable only by the user running agentq. Nothing is created at `result.json`
itself: an executor that writes nothing leaves nothing to read.

`AGENTQ_RESULT` is removed from the model's own process environment
(`env -u AGENTQ_RESULT pi …` / `… claude …`, and from the CUA executor's host
child processes). Without a sandbox this hiding is best-effort: a model running
as the same user can still read the parent's environment (`ps eww`, `/proc`).
What agentq actually relies on is that the executor deletes anything at the
path once the model exits and then writes its own result atomically, so a file
the model planted is never the one read back. A model that keeps a background
process alive past the executor can still race that; run untrusted jobs in a
sandbox that does not mount the result directory into the model's view.

The executor writes ONE JSON object there, atomically (write a temporary file in
the same directory, then rename over the target), encoded by a JSON encoder
rather than shell string interpolation:

```json
{
  "version": 1,
  "worktree": "/abs/path/or/null",
  "branch": "agentq/job-<id>",
  "session": "<session id or path, or null>",
  "usage": { "inputTokens": 0, "outputTokens": 0 },
  "verification": "passed",
  "stop": false
}
```

`version` (`1`) and `stop` (boolean) are required; every other field may be
omitted and is read as `null`. `verification` is `passed`, `failed`, or `null`.
`unexpectedCommits` is a non-negative integer counting commits the agent made
in no-commit mode, or `null` when there were none. Unknown top-level keys are
rejected, and the file is capped at 64 KiB.

`usage` is filtered rather than rejected. Only the fields the sinks consume are
kept (`inputTokens`/`input_tokens`/`input`, the output, cache and total-token
names, `totalCost`/`total_cost`/`total_cost_usd`, a numeric or breakdown
`cost`, and the `provider`/`model` attribution); each must be a finite,
non-negative number within bounds (tokens `<= 1e10`, cost `<= 1e4`). Anything
unknown, non-numeric, negative or implausible is dropped, and a usage object
with nothing usable left is written and read as `null`. agentq never clamps or
invents a number the executor did not report.

agentq reads that file through one descriptor opened `O_RDONLY|O_NOFOLLOW`
(no symlink is followed), requires a regular file owned by the user running
agentq whose mtime is not older than the executor's start, and reads at most
64 KiB + 1 byte to detect a file that grew. It then applies the same safety
checks as before to `worktree` and `branch`: a worktree must stay inside the
job's own footprint, and a branch must be a sane refname. Nothing in stdout can
influence the persisted worktree, branch, session, usage, verification or stop
flag.

When the file is absent, empty, oversized, not JSON, or off-schema, the run's
metadata is `null` and the reason (`result_file: 'missing'` or `'invalid'`) is
appended to the job log and reported by `run-next --json`. There is no fallback
to scraping stdout, and the process exit code is unchanged.

The shipped executors (`pi-task.sh`, `pi-workflow.sh`, `claude-task.sh`, and
the CUA feedback executor) implement this contract; `pi-issue.sh` and
`claude-issue.sh` remain as two-line wrappers for callers that invoke them by
path. `src/runners/executor-input.js` is the shared stdin reader; `src/runners/result-file.js`
holds the schema, the atomic writer and the reader. A writer failure removes
any partial file, so the run reports `missing` rather than reading a fragment.
Custom `--executor` targets and persisted executors receive the same
`AGENTQ_RESULT` path and are expected to honour it. They also receive the
generic `agentq.task-input/v1` shape and its digest on stdin (with
`AGENTQ_PINNED_INPUT=1` and `AGENTQ_INPUT_SHA256`) and must verify that shape
instead of the old `agentq.github-issue-input` snapshot. A standalone run
without `AGENTQ_RESULT` writes no result file.

Two fields are statements by the executor, not by agentq:

- `stop` is model-controlled. The shipped executors set it when the agent's
  last non-empty output line is exactly `SHOULD_FULLY_STOP=true`, and agentq
  only acts on it when the run was started with `--stop-when`.
- `verification` is only read in `--cua` mode, where the executor (the CUA
  guest's own `--verify` run) reports `passed`/`failed`. Every other mode
  ignores it and runs `--verify` itself in the job worktree.

## Verification, retries, and dependencies

### Verification

```bash
npm run agentq -- drain --verify 'npm test'
```

The command runs inside the job worktree after a successful agent exit. A failed
check records `unverified`, not `succeeded`, and returns a non-zero process
status.

### Worktree setup

```bash
npm run agentq -- drain --setup 'npm ci' --verify 'npm test'
```

A fresh git worktree has no installed dependencies, so `--verify` would fail
at once (`biome: command not found`) and the agent could not run the
project's tests. `--setup CMD` runs once in a newly created job worktree
before the agent starts, with the worktree as its working directory (through
the sandbox wrapper when one is set, like `--verify`). Without `--setup`,
the repo's `agentq.setup` git config applies — set it once per repo with
plain git config:

```bash
git config agentq.setup "npm ci"
```

The config is read from git itself, never from a file inside the repo: a
repo's content must not be able to make agentq run a command. MCP
`dispatch_task` accepts no setup argument (unknown arguments are rejected);
a dispatched worker still picks up the repo's git config, which only the
machine owner can set.

Setup runs once per managed worktree, never for a non-git `repo_path` run
in place. A retry after a successful setup skips it; a retry after a failed
one (the task is re-pended and the worktree kept) runs it again. Success is
recorded as `agentq-setup.done` in the worktree's own git dir, so it never
shows up as a change. Its output lands in the job log under a `--- setup ---`
header, and the command is recorded in the task's `completed` event payload
so `agentq show --id` says what ran. A failed setup (non-zero exit or
timeout) ends the attempt before the agent runs, as infrastructure recovery —
not a model failure — so it counts against neither the model nor the path.
The verification identity is captured after setup, so installed (gitignored)
files never count as artifact changes.

### Retry with backoff

```bash
npm run agentq -- drain --retry 3 --verify 'npm test'
```

A retry is a new claim of the same task: the failed attempt is recorded, the
task is re-pended, and it is re-claimed by id with a fresh claim token. If
another owner requeued or claimed the task during the backoff, the retry is
superseded and no second executor runs. The default backoff is exponential;
tests can set `--retry-base-ms 0`. Local tasks are stored with one attempt per
claim, so the store never retries on its own — `--retry` is the only retry
policy in local mode.

### Dependencies

```bash
npm run agentq -- enqueue --repo . --issue 101 --model auto --trusted
npm run agentq -- enqueue --repo . --issue 102 --model auto --trusted --depends-on 3f2a8c1e
```

A dependent job stays blocked until every prerequisite succeeds. Failed or
unverified prerequisites remain visible rather than silently releasing later
work.

### Stop condition

```bash
npm run agentq -- drain \
  --stop-when 'all tests pass and the README documents the flag'
```

The condition is forwarded to the executor. A job can emit the exact final
sentinel `SHOULD_FULLY_STOP=true`; the executor reports that as `"stop": true`
in its result file, and the drain then leaves remaining jobs pending. Only the
agent's last non-empty line counts, so an issue body that merely mentions the
sentinel cannot end a drain, and agentq never reads it back from stdout.

## Agent-facing execution facts

Use `node bin/capacity.js` for read-only execution paths, observed Pi models,
quota state/freshness and harness constraints. It informs agent reasoning;
it neither selects nor dispatches work. See [capacity.md](capacity.md).
The queue resolver below reads the same quota snapshot. Shepherdr profiles are
not configured by `update-subagent-models.sh`.

## Quota-aware model selection

`--model auto` resolves when the job starts, not when it is enqueued. This avoids
reserving a model that is saturated by the time work runs.

```bash
npm run agentq -- pick
npm run agentq -- pick --tier big --json
npm run agentq -- drain --tier small --verify 'npm test'
npm run resolve-model -- --tier medium
node src/lib/quota-resolver.js --all --json
```

Routing is data-driven, not a hard-coded ladder:

- `$AGENTQ_HOME/config/runnables.json`: which model id runs on which quota path and harness.
- `$AGENTQ_HOME/config/roi.config.json` `paths[].models`: which models each subscription covers.
- `$AGENTQ_HOME/data/roi-output.json`: intelligence (`genIntel`) and cost (`mtok`) per model.
- `$AGENTQ_HOME/data/quota.json`: per-path windows, observation time, and reset time.

Coverage and runnables are different questions. `paths[].models` says "this
subscription offers this model" — a list of model keys (normalized with
`@juanbenjumea/roi-tracker/lib/model-key.js`), or `["*"]` for a metered pay-per-token path that serves
whatever the registry lists; a missing or empty list covers nothing. A runnable
says "I have wired this model for dispatch on this path". A runnable's path is a
quota path id, so coverage is the union over every config entry that funds it
through `sourcePath` — a newer plan for the same quota path covers what it
serves, even when an older entry's model list is stale. Scoring needs
coverage, so a model can be scored without a runnable, but a runnable whose
path does not cover its `modelKey` is a setup mistake: roi-tracker's `npm run verify` fails
with `runnable <id>: path <path> does not cover <modelKey>`, and `agentq pick`
warns instead of refusing to route. Coverage lives in your config, never in the
benchmark registry, so a new subscription is one config entry and a registry row
that still carries an old `on*` column is simply ignored.

The router ranks eligible runnables cheapest-first, then by soonest reset, then
by this user's own outcome record (only where the first two tie), then by
intelligence. `--tier small|medium|big` (default `medium`) sets the
intelligence floor. Unknown or stale quota is never treated as available: a path
without a fresh observation is ineligible, and when nothing is eligible the run
fails with the rejection reasons instead of silently falling back to a model.
Explicit model ids bypass routing entirely.

`--check MODEL` reports a model's capacity entry and eligibility; `--all` lists
every tier. Both read the same snapshot the queue uses.

### Quota windows

`config.paths[].quotaWindows` says how a path's windows combine into one
headroom figure, and it defaults to `"all"`: every window binds, so a path's
headroom is the smallest headroom over the windows that have not reset. That is
the safe reading, because most providers enforce every limit at once — Claude
Max has a 5-hour and a weekly limit, Go has 5-hour, weekly and monthly ones —
and any exhausted window blocks the path. Taking the best window would report a
path as available whenever its shortest window had room, which fails open.

Use `"any"` when the windows really are alternatives: separate sub-accounts, or
model groups, where using up one leaves the others usable. Then headroom is the
largest, and the path stays available while any window has room. A window past
its reset counts as 100% headroom under either mode, and a path with no windows
reports 100%. Under `"all"` a saturated path's reason names the binding window,
for example `headroom below threshold (weekly: 0% left)`.

A window may also carry `period`, a provider-declared duration string parsed
with the label rules below (`monthly`, `5h`, …). It outranks the label, which
matters when the label names no length: Mistral's budget windows are labelled
`Month` and `Vibe`, and the fetcher marks both `period: "monthly"` so pace can
project them.

### Quota pace

A subscription path's cost is not flat: it depends on how fast the window is
being consumed. Each window's duration comes from `windowMinutes` when it is a
positive number, then from `period`, otherwise from its label (`5h`, `5-hour`,
`daily`, `weekly`, `monthly`, `<n>m|h|d`, case-insensitive). A parenthetical
qualifier is ignored, so `5-hour (gosingle)` is a 5-hour window, and a label
such as `requests`, `concurrency` or `total` describes no duration. With
`elapsedPct` the fraction of the window already gone and `usedPercent` the
quota consumed,
`projectedPct = usedPercent / (elapsedPct / 100)` extrapolates linearly to the
reset. It is null before 5% of the window has elapsed, where extrapolation is
noise. The binding window is the one with the highest projection (the earliest
reset breaks a tie) and reports
`pace: { window, usedPct, elapsedPct, projectedPct, state }`, where `state` is
`behind` below 80, `ahead` above 110, and `on` in between.

`quotaPressure = clamp(0.25, 4, projectedPct / 100)` scales the list price into
`effectiveCostPerMTok`, and that is what routing orders and the shortlist roles
compare: quota behind pace is cheap because it would reset unused, quota ahead
of pace is dear because spending it now displaces later work. Pressure only
scales cost — it never makes a saturated path eligible — and a path with no
projection keeps its list price and today's order.

### Subscription prices

A list price blended with one global `costBlend` is wrong for an allowance
subscription in two ways. The subscription has its **own price list** and a per
model **allowance**: one shared quota, where each model lists the list-price
dollars the monthly fee buys. And the **token mix** differs per model and
harness, so cache-read prices — not input prices — decide the blended cost.

Declare the subscription's list on the config path:

```json
{
  "id": "go",
  "fee": 10,
  "offPeakHours": [
    { "tz": "UTC", "start": "01:00", "end": "04:00" },
    { "tz": "UTC", "start": "06:00", "end": "10:00" }
  ],
  "prices": {
    "atlas-flash": {
      "input": 0.15, "output": 0.6, "cacheRead": 0.003, "cacheWrite": null,
      "monthlyLimit": 100,
      "offPeak": { "input": 0.15, "output": 0.6, "cacheRead": 0.003, "cacheWrite": null },
      "longContext": [{ "aboveTokens": 512000, "input": 0.6, "output": 2.4, "cacheRead": 0.12 }]
    },
    "atlas-mini": { "input": 0.05, "output": 0.2, "cacheRead": 0.001, "monthlyLimit": 15, "free": true, "until": "2026-12-31" },
    "o-mini": { "input": 0.1, "output": 0.4, "cacheRead": 0.002, "monthlyLimit": 15, "dataSharing": true }
  }
}
```

Prices are USD per 1M tokens. The cost of a model on such a path is

```text
mixed list price = Σ share × price          (cache-read, cache-write, input, output)
cost             = mixed list price × (fee ÷ monthlyLimit)
```

`monthlyLimit` is the list-price dollars per month the fee buys: $1 of usage on
a $100 limit draws 10% of its value from the quota, while a model on a $15
limit draws 67%. `null` means pay-per-token — no scaling. The fee is the sum of
the **active** config paths that fund this quota path (the same
`sourcePath ?? id` rule coverage uses), so two active plans for one quota path
are two payments for the same allowance.

| Field | Meaning |
| --- | --- |
| `input`, `output`, `cacheRead`, `cacheWrite` | USD per 1M tokens. A `null` price counts as 0 and the reason says `(no X price)`. |
| `monthlyLimit` | List-price dollars the fee buys. `null` = pay-per-token. |
| `offPeak` | An alternative price set. A field it omits falls back to the peak price. |
| `longContext` | Stored and validated, **not used for routing yet**. |
| `free` | `true` means cost 0. |
| `until` | `YYYY-MM-DD`. From that date the model is rejected: `free tier ended <date>`, or `price entry expired <date>` when it is not free. |
| `dataSharing` | `true` says the provider may retain prompts (see below). |

`offPeakHours` sits on the same path entry and is optional. Without it the peak
price always applies and the reason says `peak price (no off-peak schedule)`.
It is either one window object, `{ "tz", "start", "end" }`, or a non-empty
array of them — a provider with several off-peak blocks a day, like OpenCode Go
above, lists each block and off-peak is active when **any** window contains
`now`. Each window carries its own `tz`, may wrap past midnight (`16:30` →
`00:30`), and its end is exclusive. Overlapping windows are allowed. An empty
array is an error, and so is a malformed window (unknown zone, bad time, equal
start and end). A negative price, a non-positive `monthlyLimit` or a malformed
`until` is a config error too; a price key the path's coverage does not list is
a warning (`"*"` covers all).

**Precedence.** `path-price` wins, then the registry/ROI price (`roi`), then an
AA list price (`aa-price`). `costSource` says which one applied, and only
`aa-price` keeps the `~$` marker in the CLI: a path price is the subscription's
own list, not an estimate.

**The token mix.** The observed mix comes from
`<home>/data/ccagg-by-model-path.csv`, per (model, path). The fallback chain is:
rows for that model and path, then rows for that model on any path, then the
config's global `costBlend` (`cache` → cache-read, cache writes 0 unless
`costBlend.cacheWrite` is set). A level only counts at ≥ 1,000,000 tokens.
There is no harness-level fallback: the CSV has no harness column, so a
per-harness mix cannot be observed and is not invented. A missing or
unparseable CSV means the global fallback, never an error. The mix applies to
`path-price` and `aa-price` costs; a `roi` cost is the ROI pipeline's own blend
and is carried through unchanged.

Each choice carries `costBasis: { source, mix, mixSource, mixTokens, peak,
allowanceScale }` and a reason that explains the number, for example:

```text
cost $0.0012/MTok (path price, off-peak, mix 95/0/5/0 cache-read/write/in/out observed 41M tok, × $10/$100 allowance)
```

Quota pace then scales that cost into `effectiveCostPerMTok` exactly as before.

**Gap report.** `agentq paths gaps [--json]` lists, for every path with a
`prices` table, the priced models that have no runnable on that quota path
(cheapest first, with their computed cost) and the runnables whose model has no
price entry — those fall back to `roi` or `aa-price`. The same report is the
read-only MCP tool `path_gaps`.

**Data sharing.** A price entry with `dataSharing: true` marks the catalog
entry, the choice and the option, and adds the reason `data sharing: provider
may retain prompts`. `agentq pick --private` (MCP: `private: true`) rejects
those choices with `data sharing: excluded for private work`. An explicit model
passed to `dispatch_task` is never blocked on it — the caller asked for it —
but the `model-chosen` event records `dataSharing` so a later review can see
what was sent where.

### Options, not a verdict

agentq informs rather than chooses. Ranking answers "what is eligible, cheapest
first", which is not a decision, and the full ranked list is too long to reason
about. So a recommendation is a **shortlist** of up to four options, each
carrying the roles that make it interesting:

- `cheapest` — the lowest pace-adjusted cost per MTok. Found by price, not by
position, so a degraded path can still be cheapest. Omitted if no price is known.
- `smartest` — the highest intelligence. A measured score beats an AA-derived
  estimate when the two tie.
- `expiring` — the most-behind path: among choices whose pace is `behind`, the
  lowest projection, which is the most quota projected to go unused. Ties go to
  the earlier reset. Left out when no choice is behind pace.
- `best-value` — the most intelligence per pace-adjusted dollar among scored,
  priced choices, even if the winner already has another role. Free paths
  compete by intelligence only if no scored paid choice exists.

A choice that earns several roles is one option with several roles, the
remaining slots are filled in rank order as `alternative`, and ties prefer a
path that is not already on the list so the options stay distinct. A degraded
path may appear, always with its degraded reason attached.

The result also carries a `default`: the head of the ranked list. It exists only
for `auto` — the dispatch mode where nobody is there to choose — and is not a
verdict on the options. A caller (a person, or a main assistant reading the MCP
tools) picks an option and passes its id to `dispatch_task` as `model`; the
choice is recorded in the task's event trail with the roles that model played.

### Track records

A score says how a model does in general. It says nothing about how it did on
*this* work, and many cheap subscription models have no score at all, so
routing rejects them as `unscored`. A **review** closes that gap: the caller (a
main assistant, or a person) looks at what a model produced and records a
verdict.

```bash
agentq review add --task <task-id> --verdict accepted-with-fixes --note "tests needed a rerun"
agentq review list --model mistral/deepseek-v4-1-flash-1017
agentq review stats
```

`agentq review inbox [--limit N] [--json]` lists succeeded and failed tasks in
an existing queue without a review linked by full task ID. Oldest completions
come first (missing finish times last); the default limit is 20, maximum 100.
Inspect a result with `agentq show --id ID` before recording a verdict. A failed
run is not automatically a rejected review. This is a task-level inbox, not an
attempt history: any linked review removes the task, even after a requeue.
Over MCP, use the read-only `review_inbox` tool and inspect a row with `get_task`.
On the orchestrator dashboard, **Load review inbox** shows up to 20 tasks. Use
**Inspect** for task details. Its **Last recorded completion** section shows the
worker summary, executor exit, reported verification and (when available) the
verification command, exit and artifact check. Branch, worktree and log paths
are displayed as text, not opened. A missing verification flag is not a failed
check, and a worker report is not a review verdict. Choose a verdict and optionally add a note, then select **Record verdict**. The
form appears only for an unreviewed, finished task with attributable work.
Submitting refreshes the inbox. `POST /api/tasks/:id/review` uses the queue’s
existing API auth, accepts only the inspected revision, verdict and optional
note, and refuses a stale or duplicate submission with HTTP 409. It records
`dashboard` as the review channel, not an authenticated person's identity.

`--verdict` is `accepted`, `accepted-with-fixes` or `rejected`; `--tier` is
`small`, `medium` or `big`. `--task` is optional because the work may not have
gone through the queue. For queued work, pass the full ID or a unique prefix of
at least six characters. Unknown or ambiguous IDs are refused without adding a
review. The stored link is always the full ID for new CLI reviews; older reviews
are not rewritten. For linked CLI reviews, omit `--model` and `--tier` to use
recorded attribution. An explicit model must match, even if the historical
model is no longer in the runnable catalog. Off-queue reviews still require a
known model and an explicit tier. Over MCP the equivalent is `review_task { id, verdict, note?, tier? }`: the model is the one
the task actually ran on (the latest `model-chosen` event, else the task's
stored model), and the tier is the argument, else the tier recorded at
dispatch, else `medium`. Only a `succeeded` or `failed` task can be reviewed.

Reviews fold into a **track record** per model key and tier. The key is the
catalog's own (`runnable.modelKey ?? modelKey(runnable.id)`), so the same model
on two quota paths shares one record. Verdicts are weighted:

| verdict | weight |
| --- | --- |
| `accepted` | 1 |
| `accepted-with-fixes` | 0.5 |
| `rejected` | 0 |

Tier inheritance is one-directional: a review at `big` also counts for `medium`
and `small`, and one at `medium` also counts for `small`. Doing well on harder
work implies easier work; the reverse does not follow. A `verify_failed`
path outcome counts as a `rejected` review with source `verify`, but only for a
task that has no explicit review — the considered verdict always wins. Those
rows carry no tier, so they count at `medium` (and, by inheritance, `small`).

Each record reports `n`, the counts per verdict, the weighted `rate`, and the
**Wilson score lower bound at 95%** of that rate (`z = 1.96`). The bound is what
keeps a small sample honest: 5 of 5 accepted is only ≈0.566, while 10 of 10 is
≈0.722. The mirrored upper bound is reported too (`upperBound`), and it is what
lets bad evidence be honest in the other direction: only when even the
optimistic reading misses the bar does a record argue against its model.

A track record does two things.

First, it can **unlock** a model. An entry with no intelligence at all becomes
eligible for a tier when its record has at least `minReviews` reviews and a
lower bound of at least `minLowerBound`; its intelligence stays unknown (`—` in
the table) and it sorts by cost like everything else. Both thresholds are
overridable in `config/roi.config.json`:

```json
"trackRecord": { "minReviews": 5, "minLowerBound": 0.7 }
```

Second, it can **order** choices — but only where everything else already ties,
and only coarsely. Among choices with the same pace-adjusted cost and the same
reset time, a record that clears the bar sorts ahead of one that does not, which
sorts ahead of an undecided interval. This is the one place where what this
user's own reviews say outranks the benchmark score, and it applies there on
purpose: the score is a claim about models in general, the record is evidence
about this queue's work, and a tie is where the general claim has nothing left
to say. Cost and window still lead, so a record never outvotes a cheaper or
fresher path, and below `minReviews` reviews — or with an interval still
straddling the bar — the record changes nothing at all.

The order is therefore `effectiveCostPerMTok asc`, `resetsAt asc`,
`trackRecord desc`, `intelligence desc`, `id asc`, and the thresholds used are
the ones `rank()` returns in `policy.trackRecord`, so a caller can see exactly
what bar the order was measured against. Every ranked choice carries its record
and a sentence naming that bar (`track record 6/6 at big (95% interval
0.61-1.00, undecided against the 0.70 bar)`). `pick` prints the record as a
`record` column (`5/6`, or `—`), `agentq review stats` prints the full table,
and the `track_records` MCP tool returns the same rows as JSON.

`review stats` and `track_records` also report `needed`: how many more accepted
reviews would clear both thresholds, counted one review at a time from the
record as it stands (`src/core/track-record.js:reviewsToUnlock`). `0` means the
record already unlocks, and `—` (JSON `null`) means nothing within the next 100
reviews does — the cap is `REVIEWS_TO_UNLOCK_MAX_K`, and a `minLowerBound` of 1
always lands there, because a Wilson bound never reaches 1. It is a distance to *these* thresholds, so both readers measure it with the
policy they route with: the CLI's effective `trackRecord` config, and the MCP
server's own (its host supplies it through the same snapshot core that routing
reads, falling back to the defaults when it cannot). It is informational:
routing never reads it.

Reviews live in the queue database (`reviews` table), so they travel with the
queue. A missing database or a database from before the table existed means no
records, never an error — routing then behaves exactly as it did before.

A recorded review can be corrected with `agentq review amend --id N
[--verdict V] [--tier T] [--note TEXT]`: at least one of the three is required,
the verdict and tier are validated exactly as `review add`, and the model,
task and reviewer are frozen. The amendment is stamped on the row
(`amended_at`), and `review list` prints each review's numeric `id` so you know
what to point `amend` at. Track records are recomputed from the current rows,
so an amend flows straight through to `review stats` and `pick`.

### Recorded cost per accepted task

`agentq review costs [--json]` reads an existing queue without dispatching or
changing routing. Within each reviewed runnable ID, exact tier and repository,
`usdPerAccepted` is the sum of recorded USD for all included tasks (including
rejections and accepts with fixes), divided by the number accepted without
fixes. With no clean accepts the rate is null, not zero.

`coverage` counts finished tasks and those with at least one linked review,
separately for `succeeded` and `failed`. A task with two reviews or without a
price counts as reviewed here even though its cost is excluded below. Compare
the two fractions before using the cost figure: if failures rarely get reviewed,
the reviewed sample can make the model look cheaper than it is.

This describes reviewed work only, not subscription spend or comparative model
quality. `excludedReviews` counts review rows outside the cohort by first
applicable reason: no linked task, multiple reviews, non-single attempt or
manual requeue, missing or multiple usage rows, or no positive finite cost.
A stored zero cannot distinguish free usage from a missing price. Attribution
uses the review's model label, not a reconstruction from token logs.

The read-only `review_costs` MCP tool returns the same JSON report.

### Path health

Every execution attempt's outcome is recorded per quota path (`path_outcomes`:
`ok`, `timeout`, `error`, `verify_failed`, `lost`): the local runner writes it
through its queue sink, and the orchestrator writes it in the HTTP completion
route for remote workers. `lost` is written by lease recovery
(`recoverExpiredTasks`): the attempt's lease expired with no completion report,
so the worker hung or died. Routing then folds the last hour of outcomes into
per-path health: a path whose most recent 3 outcomes are all
`timeout`/`error`/`lost`, with the last one less than 30 minutes ago, is
**degraded**. Any `ok` after the failures resets it, and `verify_failed` (exit 0
with failed verification — a task failure, not an infrastructure failure) never
counts against the path.

`lost` has a known trade-off: a machine that sleeps with several running jobs
on one path wakes up with all of them recovered as `lost`, which can push that
path into the degraded state for up to the 30-minute cooldown even though
nothing is actually wrong with the provider. That is acceptable by design: a
degraded path is only demoted (sorted after healthy choices), never rejected.

Local runs record no `lost` outcome: a hung local executor is already bounded
by the executor timeout and recorded as `timeout`, and a dead local worker
process found by `agentq recover` usually means a manual kill or reboot rather
than a provider failure, so it is deliberately not counted against the path.

A degraded path stays eligible but sorts after every healthy choice, so a
wrong "no model" never beats a slow one. The degraded choice carries a
reason such as `path degraded: 3 consecutive failures (2 timeout, 1 lost), last 12m ago`,
and `pick` and the interactive menu print a short `degraded` marker alongside
the table. `quota-resolver` accepts the same health map programmatically and
notes a degraded pick on stderr. A DB read failure never breaks routing — it
is logged once to stderr and the command routes without health. Set
`AGENTQ_PATH_HEALTH=0` to disable it.

To update external pi workflow settings from the same policy:

```bash
./bin/update-subagent-models.sh
./bin/update-workflow-tiers.sh
```

`update-workflow-tiers.sh` writes only tiers that resolved. A tier that does not
resolve keeps its existing value in `~/.pi/workflows/model-tiers.json`, the
warning names the tier and the resolver's message, and the script exits
non-zero. There are no hard-coded model fallbacks.

### Quota freshness

Quota older than six hours is unknown, and nothing collects quota on its own.
So that an idle machine does not silently lose every `auto` decision, the
commands that are about to route (`pick`, and `run-next` / `drain` / `run --id`
when the task's model is `auto`) check the snapshot first and collect it when it
is stale:

```text
quota refreshed in 12.3s
quota refresh skipped: collector exited 1
```

One line is printed only when a collection actually ran: a fresh snapshot, an
opt-out, a rate-limited attempt, and a refresh another process already finished
all stay silent.

The refresh runs the same collector as `npm run collect-quota` as a subprocess
(90 s timeout). It is deliberately conservative:

- fresh data is never re-collected (same six-hour window routing uses);
- one collection at a time across processes. The lock next to the snapshot
  records `{ pid, startedAt, nonce }` and is created by writing the complete
  record to a private file and hard-linking it into place, so it is never
  visible empty or half-written (leftover files from a process that died
  mid-acquire are swept once they are a minute old). A second caller waits and
  re-reads instead of starting another collection. A lock is broken only when
  its holder is dead or it is older than 2x the timeout; breakers are
  serialized by a breaker directory whose own staleness is 30 s, and the break
  re-reads the lock and unlinks it only when it still carries the exact owner
  record that was judged stale, so a lock that changed hands is never removed.
  A release only removes a lock that still carries its own nonce;
- at most one attempt per ten minutes, including after a failure, so a broken
  collector is not retried on every command (and if the attempt stamp cannot be
  written, the command does not collect at all rather than collecting on every
  call). The stamp is written before collecting, so a **cancelled** collection
  still counts as an attempt: an interrupted refresh does not retry
  immediately;
- failures never fail the command: they are reported as a skipped refresh, and
  the collector's stderr (which can contain account labels) is not echoed;
- if the process is interrupted (SIGTERM/SIGINT/SIGHUP) or exits mid-collection,
  the collector's process group is killed and the lock is released before the
  signal is re-raised with its default behaviour. A cancellation (the MCP
  server's client going away) kills the collector and then waits for the
  collection to settle before the lock is released, so a replacement collection
  never starts alongside one that is still writing.

Pid liveness is single-host: sharing one `data/` directory between hosts or
containers is not supported, because a lock held by another machine looks like
a dead holder here and the collector would run twice.

`--no-quota-refresh` disables it for one command, and `AGENTQ_QUOTA_REFRESH=0`
disables it for a process (the MCP server included). A custom snapshot path
(`--quota` / `AGENTQ_QUOTA`) is not refreshed with the shipped collector, which
always writes `$AGENTQ_HOME/data/quota.json`.

`AGENTQ_QUOTA_COLLECTOR=<script>` is a **test hook** (and an escape hatch for a
deployment that collects elsewhere): it replaces the collector command, is
resolved to an absolute path, and because the replacement may write any file it
also lifts the custom-path guard above. It is not a supported way to point the
shipped collector at another snapshot.

## Recovery and cancellation

```bash
npm run agentq -- cancel --id 3f2a8c1e
npm run agentq -- recover --max-age-min 60
npm run agentq -- prune
```

`recover` returns interrupted **local** jobs to pending: only claims made by
this host (`local-<hostname>-*`). A local claim holds a full executor-window
lease (there is no heartbeat process), so liveness comes from the job's PID
file: an old local task whose executor is gone is re-pended, and one whose
executor is still alive is left alone. Expired orchestrator leases are the
orchestrator server's job (`npm run orchestrator -- recover`), so a shared
database never has one worker stealing another's task. Recovery does not reset
the attempt counter; only an explicit `requeue` starts a fresh budget.

Lease recovery follows the issued lease, not the heartbeat. A running claim is
stale only when the lease it was issued — or last renewed by a heartbeat — has
expired; a heartbeat older than the orchestrator's `--recovery-minutes` window
(default 60) never re-pends a claim whose lease is still in the future. A worker
that dies is therefore recovered when its last renewed lease runs out, up to the
claim's lease length (about 12.5 h for `agentq` workers), so a long synchronous
step or a lost beat cannot get a live task duplicated. Heartbeat staleness
decides only rows without a lease
(legacy claims), which fall back to `COALESCE(last_heartbeat_at, started_at)`
against the cutoff.

`task_events` records every claim, attempt, retry, completion, recovery,
requeue and prune. `cancel` kills the executor's process tree and records the
task as failed with a cancellation reason (the schema has no separate cancelled
status). A task that already finished is never overwritten: its stale PID file
is removed instead.

## Orchestrator mode

Start the service:

```bash
npm run orchestrator
# non-local deployment
AUTH_TOKEN='replace-me' npm run orchestrator -- --host 0.0.0.0 --port 8090
```

Use it from `agentq`:

```bash
npm run agentq -- \
  --source orchestrator \
  --orchestrator-url http://127.0.0.1:8090 \
  enqueue --repo /path/to/repo --issue 42 --model auto --trusted

npm run agentq -- --source orchestrator drain --verify 'npm test'

# Feedback tasks require a matching queued model and an explicit boundary.
npm run agentq -- --source orchestrator --kind feedback run-next --model auto --cua
```

The browser dashboard is served at `/`. The service supports task creation,
claiming, approval/rejection, completion, bulk operations, export, worker
heartbeats, rate-limit leases, and server-sent events.

Important endpoints:

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/tasks` | create a task |
| `GET` | `/api/tasks` | list/filter tasks |
| `POST` | `/api/tasks/next` | claim next runnable task |
| `POST` | `/api/tasks/:id/result` | complete/fail a claimed task |
| `POST` | `/api/tasks/:id/approve` | approve pending work |
| `POST` | `/api/tasks/:id/reject` | reject pending work |
| `POST` | `/api/workers` | register a worker |
| `POST` | `/api/workers/:id/heartbeat` | renew the claims the beat names |
| `GET` | `/api/events` | SSE event stream (bearer header; a URL token is refused) |
| `GET` | `/api/tasks/export?format=csv` | export task data |

`/api/tasks/next` is `POST` only: claiming moves a task to running and takes
its lease, and a `GET` claim is exactly what a cross-site link or `<img>` tag
triggers. Any other method answers `405` with `Allow: POST`; there is no
`GET` fallback. Claim filters (`kind`, `model`, `modelOverride`,
`maxAttempts`, `worker`, `leaseMinutes`) stay in the query string and the
request is bodyless.

A request that carries a body must declare `Content-Type: application/json`
(`415` otherwise). Bodyless requests are exempt: a `POST` with no body needs no
media type, which is how the dashboard's prune button and `curl -X POST` call
the API. `OrchestratorWorker` sets `Content-Type: application/json` on every
request it makes, including the bodyless claim and heartbeat, so the media-type
gate never affects it.

The gates run in this order and the first one that applies answers: denied CORS
origin or cross-site fetch metadata (`403`, before routing), `AUTH_TOKEN`
(`401`), the claim method (`405`), a body without a JSON media type (`415`),
then the route (`404` for an unknown path).

CORS handling is unchanged for configured clients: an origin listed in
`AGENTQ_CORS_ALLOWED_ORIGINS`, or the exact loopback `Origin`/`Host` pair, is
still served — including a `POST` the browser announces as
`Sec-Fetch-Site: cross-site`. What is refused is an unsafe method (`POST`,
`PUT`, `PATCH`, `DELETE`) announced as `cross-site` or `same-site` without such
an origin, including when it sends no `Origin` at all. A malformed `Origin` —
empty, `null`, or one carrying userinfo, a path, a query or a fragment — is
denied rather than compared. Safe methods, and non-browser requests that send
no fetch metadata, are unaffected.

### The dashboard session

The page served at `/` carries no data of its own: it loads, then reads
`/api/*`, so the `AUTH_TOKEN` gate covers everything it shows. With a token
configured the first refused read asks for it once — five parallel reads share
one prompt — and the answer lives in the page's memory only. It is never
written to storage and never put in a URL, so a reload asks again and closing
the tab ends the credential's life in the browser. Storage that is denied
outright (a private window, blocked cookies) does not break the page; the token
and the approve/reject operator name, which is not a secret and may persist,
simply stay in memory.

Two deliberate breaking consequences:

- **`GET /api/events?token=...` no longer works.** The stream is gated like
  every other read — `401` without the header — and a `token` in the query
  string is refused with `400` even when a valid header accompanies it, and
  even when no token is configured at all. A credential in a URL lands in
  access logs, proxy logs, shell history and `Referer`; accepting it "just for
  the stream" would keep that leak alive. The refusal names the rule and never
  echoes the submitted value. The dashboard reads the stream with a same-origin
  `fetch` that sends `Authorization: Bearer`, `redirect: 'error'`, and frames
  the bytes itself — comments, `retry:` hints and data-less keep-alives are
  ignored, only a complete frame of a known event triggers a refresh, and a
  frame split across reads (CRLF included) still parses.
- **A page opened before the upgrade has to be reloaded.** A tab still running
  the old script has no header to send, so the server refuses its stream and
  its own reconnect loop keeps failing; reloading it is the way back in. The
  page described here asks for the token once instead: entering it reconnects,
  and cancelling stops reconnecting and leaves `Authentication required —
  reload to enter a token` in the live indicator rather than prompting in a
  loop. An older build also stored the token under the `localStorage` key
  `orchestratorToken`; this one removes that key on load without reading it, so
  a token from a previous version is never reused — the reload asks once
  more.

Live updates are still the `/api/events` stream. One connection and one retry
timer exist at a time; EOF and a transient failure reconnect with a backoff
that starts at 1 s, doubles to a 30 s cap, and restarts once a frame is
delivered. `pagehide` aborts the connection and clears its timers, and a page
restored from the back/forward cache reopens the stream. If the stream never
opens (a proxy that buffers events, an extension that blocks it) the page falls
back to polling every 5 s, as before.

### Creating a task

`POST /api/tasks` is the operator's enqueue over HTTP: the same act as
`agentq enqueue` or the dashboard's create form, under the same `AUTH_TOKEN`.
Authentication and reachability are unchanged — a bearer token when
`AUTH_TOKEN` is set, a loopback bind without one — and no role, scope or user
model is added. What the contract fixes is the body: a malformed request is
refused instead of stored and discovered by a worker later. The body can still
name `repo`, `executor` and the tier, which is exactly why the surface stays
operator-only.

The body is validated field by field, then the task is captured (a GitHub
snapshot, only when one is needed) and inserted. Every shape is checked before
either step, so a malformed body answers `400` naming the offending field
without a capture and without a row. What only the store can see — that each
`depends_on` id exists, and that the dependency graph stays acyclic — is
checked inside the insert's own transaction, after the capture. A request
refused because a `depends_on` id does not exist can therefore already have
spent one capture; it still leaves no row behind.

Accepted fields. Anything else — including columns the orchestrator owns — is
refused:

| Field | Shape | Notes |
| --- | --- | --- |
| `kind` | lowercase token | absent or `null` means `github_issue` when `issue_num` is given, and `prompt` otherwise; a kind that contradicts `issue_num` is refused. `github_issue`, `spec`, `prompt` and `feedback` are the known kinds; other tokens are stored as-is |
| `status` | `pending` only | any other value would be a queue poison |
| `priority` | integer | stored exactly; fractional, string and non-finite values are refused |
| `max_attempts` | integer `1..100` | the claim path's own range |
| `source` | short token | `cli`, `mcp` and `agentq` are reserved (`400`); omitted means `NULL` |
| `repo` | path | stored as an absolute path; need not exist locally (the checkout is on the worker) |
| `issue_num` | positive integer | required once the kind resolves to `github_issue`; refused with any other explicit kind |
| `base_branch` | git branch name | git's own ref rules, so non-ASCII and a trailing `_` are accepted: no leading `-` (an option in the runner's argv), no `@` or `@{...}` reflog shorthand, not `HEAD`, and no `..`, space, control character, `~^:?*[\`, or ref component that is empty, starts with `.`, or ends with `.`/`.lock` |
| `prompt` | string | required for `prompt`, `feedback` and `spec`; a pinned snapshot must validate and match `issue_num` |
| `model`, `provider` | short token | `provider` is the task's **quota path** (the rate-limit lease key), not the model's vendor: a non-empty value must name a path in this setup's `config/roi.config.json` (an entry's `id` or the path it funds through `sourcePath`) and is stored in that canonical spelling; anything else is refused with `400`. `provider: ""` is the CLI's unattributed sentinel and is stored as `NULL` |
| `executor` | path | stored as an absolute path; operator selection is preserved |
| `routing_policy` | `{ "tier": "small"\|"medium"\|"big" }` or `null` | any other key is refused |
| `callback_url` | absolute `http(s)` URL, at most 2048 characters | a host is required and credentials are refused, so no `file:`/`data:`/`javascript:` scheme can be stored. The runner POSTs a JSON summary of the run there once when the job finishes, with a 10 s timeout; a callback that fails is logged and does not fail the run |
| `execution_policy` | `{ commit, author }` or `null` | `author` is exactly `{ name, email }`, both cleaned of NUL/invalid UTF-8 and bounded to 128 characters; an extra author key is refused rather than dropped. The commit mode and the email form are the store's own normaliser's rules |
| `trust_level` | `agent`, `trusted_agent`, `untrusted` | an assertion by the caller under the shared token; `untrusted` forces `approval_required` |
| `approval_required` | boolean or `0`/`1` | a string is refused rather than coerced |
| `depends_on` | array of task ids (max 20) | existence and cycles are still checked inside the insert |

Refused outright, because the orchestrator sets them: `id`, `approved_by`,
`approved_at`, `claimed_by`, `claim_token`, `attempts`, `lease_expires_at`,
`last_heartbeat_at`, `result`, `created_at`, `started_at`, `finished_at`,
`task_input`. These were previously ignored, so a request could answer `201`
while the value was silently dropped — `approved_by` in particular reads like an
approval that never happened. Approval only ever happens through
`POST /api/tasks/:id/approve`.

Compatibility decisions worth knowing:

- A GitHub task without `prompt` captures the issue snapshot at creation, and
  needs `repo` to name an accessible directory on the server that runs the
  capture. A supplied snapshot is never replaced by live content, and a snapshot
  for another issue is refused before any capture runs.
- `repo` and `executor` are stored as absolute paths, matching what the CLI
  sends; a relative value is resolved against the server's working directory.
- `null` for any optional field means "not set" and is accepted, which is what
  `OrchestratorSource.enqueue` sends for the fields it does not use.
- `kind` keeps the queue's long-standing shorthand: absent or `null` with a
  positive `issue_num` is `github_issue`, otherwise it is `prompt`, the store's
  default. An explicit kind that contradicts `issue_num` is refused, never
  re-read as `github_issue`. `prompt` is required for `prompt`, `feedback` and
  `spec`; a `spec` task without a pinned input cannot run.
- The model, provider, executor and tier are recorded, not second-guessed: no
  policy beyond the queue's own constraints is applied here.

### Claim proof

A successful claim returns a `claim_token`: the proof that identifies *that*
claim, not merely the worker holding it. It is issued in the claim response
alone, with `Cache-Control: no-store`. Every other surface — `GET
/api/tasks`, `GET /api/tasks/:id`, mutation responses, SSE events, and the
CSV/JSONL exports — projects it out, so reading a task never yields a proof
that could report or renew its run.

A result report (`POST /api/tasks/:id/result`) requires both the worker
identity in the body and the claim's proof in the `X-Agentq-Claim-Token`
request header, and is accepted only when the running row still matches that
worker and that exact proof. The state machine that refused a report for a
different worker now also refuses one for a superseded claim: a run that was
re-pended and re-claimed (by this worker or a peer) cannot have its result
overwritten by the older run's report, and the fresher claim's row, result and
lease stay untouched. The proof is never written to the result, the task
events or a log — a rejected report still records its `orphaned_completion`
audit event, without the proof. `OrchestratorWorker` sends that report with
redirects refused (`redirect: 'error'`), and sends a heartbeat that carries
claim proofs the same way, so a hop cannot replay a proof at somewhere other
than the orchestrator it was configured for; a beat holding no claim carries no
proof and keeps fetch's default. A hand-written client should do the same.

The proof travels in two distinct shapes: the header above for a report, and a
per-claim entry in the heartbeat's request JSON. A claim response without a
`claim_token` is not treated as a claim at all: `OrchestratorWorker.claimNext`
fails rather than tracking or working it, because such a claim can be neither
renewed nor reported.

A heartbeat renews exactly the claims it names:

```json
{ "claims": [ { "task_id": "<id>", "claim_token": "<proof>", "lease_minutes": 750 } ] }
```

Each entry renews its own task lease and the rate-limit leases that task took,
in one transaction, fenced by task id, worker and proof. `lease_minutes`
defaults to 60 and is clamped to 24 h. The renewed lease, not the beat, is what
keeps a claim out of recovery (see Recovery and cancellation). A beat may name
at most 32 claims; a longer batch is rejected whole (`400`), so
`OrchestratorWorker` splits what it holds into successive beats of at most 32
and sends them independently — one lost beat is silent and does not stop the
ones behind it, so the claims in those batches are still renewed. An entry
without a proof is never sent: the server would reject the whole batch over it.
A beat with no `claims` array is
worker presence only: it updates `last_seen` and extends no task lease. There
is no fallback that renews by worker name — a claim whose worker went away must
become recoverable even when another worker (or the same one, after a restart)
shares that name. `OrchestratorWorker` keeps one entry per held claim, so a
worker running tasks in parallel renews each by its own duration, and it drops
an entry only when the server acknowledges a report under that entry's proof and
the entry still names it — a claim re-taken while the report was in flight keeps
its own entry.

Upgrade the worker and the server together. A pre-migration worker claims with
`GET` and now receives `405`, and a pre-migration server answers a `POST`
claim with `404`; a worker that reports without the proof header receives
`400`, and a server that does not fence reports accepts a stale claim's
result. Mixed versions are not supported. No deployment is implied by this
contract — restart both sides of your own setup in one step.

Run `npm run orchestrator -- --help` for lifecycle and cleanup flags.
`npm run orchestrator -- migrate --log data/agentq.log` performs the same
one-shot legacy import as `agentq import-log`.

### Programmatic worker

```js
const { OrchestratorWorker } = require('./src/queue/worker.js');

const worker = new OrchestratorWorker('http://127.0.0.1:8090', 'worker-1');
await worker.register();
const task = await worker.claimNext();
if (task) {
  await worker.complete(task.id, { status: 'succeeded' }, { claimToken: task.claim_token });
}
```

`complete` and `fail` require the proof of the claim that produced the outcome,
passed explicitly as `{ claimToken }`. There is no fallback to a claim the
worker happens to track for that task id, and an explicit `null` is refused the
same way an absent one is: a job object that outlived a re-claim reports under
its own `claim_token`, or not at all. The reason is the same on the server
side — reporting under the task's current claim is how an older run's result
lands on a newer one.

## Jules executor

```bash
npm run agentq -- enqueue \
  --repo /path/to/repo \
  --issue 42 \
  --model jules \
  --executor src/runners/jules-issue.js \
  --trusted

npm run agentq -- drain --verify 'npm test'
```

The executor creates a Jules session with `AUTO_CREATE_PR`, waits for completion,
and checks the PR branch into the agentq worktree so local verification still
applies. Always review Jules output before merging; remote agents can work from a
stale repository view.

Crash recovery and inspection:

```bash
npm run agentq -- jules-reconnect
npm run agentq -- jules-sessions
```

## Claude Code harness

A runnable with `"harness": "claude"` runs through Claude Code instead of pi, on
the Claude Pro subscription. `resolveExecutor` picks the executor from the
runnable's harness for the job's resolved model, so nothing about the queue
changes:

```bash
npm run agentq -- enqueue \
  --repo /path/to/repo \
  --issue 42 \
  --model claude/claude-sonnet-5-5 \
  --trusted

npm run agentq -- run-next --verify 'npm test'
```

An explicit executor still wins: `--executor` first, then an executor persisted
on the job; the harness only supplies the default. `--workflow`, feedback jobs
and `--cua` stay pi-only: a claude-harness model is refused for them before the
job is claimed. A runnable whose harness agentq cannot launch is refused the
same way rather than silently running on pi.

The native Pi wrappers (`pi-task.sh` and `pi-workflow.sh`) allocate a private
transcript per invocation under the worktree’s Git directory. Reusing the
worktree on retry preserves files, not the previous model’s conversation or
usage. For deliberate continuation, use the specific transcript path printed
at launch (also recorded in the executor result); an ordinary retry is not a
resume. Removing the linked worktree removes its transcripts.

### Executor contract

`claude-task.sh` is a sibling of `pi-task.sh` with the identical contract:

```text
claude-task.sh <issue-number|task-id> <provider/model> [--agentq-pinned-input]
```

The same pinned snapshot on stdin (`AGENTQ_PINNED_INPUT`,
`AGENTQ_INPUT_SHA256`), `AGENTQ_WORKTREE` reuse, `BASE_BRANCH`,
`AGENTQ_STOP_WHEN`, `AGENTQ_RESULT`, refusal to replace an existing branch, and
the same human-readable review block. It runs, in the job worktree and with the
prompt on stdin:

```text
claude -p --model <model> --output-format json --permission-mode acceptEdits [--max-turns N]
```

`<model>` is the runnable id without its `claude/` prefix. `AGENTQ_MAX_TURNS`
(a positive integer) sets `--max-turns`. The script never passes
`--dangerously-skip-permissions` or `bypassPermissions`.

### Permissions

Headless Claude Code cannot answer its own permission prompts, so an unanswered
prompt is a denial, not an approval. File edits are accepted
(`--permission-mode acceptEdits`). Every job also loads agentq's own settings
with `--settings config/defaults/claude-job-settings.json` (override with
`AGENTQ_CLAUDE_SETTINGS`; a missing or invalid file refuses the job with exit
`2`, it never runs without them):

- **allowed**: read-only and committing `git` (status, diff, log, show, add,
  commit, mv, rm, restore) and the usual test/lint/build commands (npm, node,
  just, pytest/uv, cargo, go);
- **denied**: `git push`/`remote`/`checkout`/`switch`/`reset`/`clean`/`rebase`/
  `worktree`/`config`, `gh`, `curl`/`wget`/`ssh`/`scp`, WebFetch/WebSearch,
  package installs and publishing, `npx -y`, `sudo`, `rm -rf`, and reads of
  `.env*` and credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/.config`, `~/.pi`, `~/dotfiles`, `~/.claude`).

The target repository's own `.claude/settings.json` still applies on top, but
deny rules win across sources, so a repository can allow more tools yet never
re-allow what agentq denies. Review both files like you review the sandbox
wrapper: an allowed `npm test` runs whatever the repository's test script says,
so an untrusted issue that rewrites that script runs code as you. That is what
the trust gate and `--sandbox` are for; a sandbox wrapper must let the executor
read the settings file. Trust is still decided by agentq, exactly as
for pi: the trust gate decides whether the job may run at all, and a `--sandbox`
wrapper receives `sandbox <executor> ...` unchanged (the claude executor is
passed through as the first argument, with the pi argument contract).

The SECURITY note at the bottom of `claude-task.sh` applies: `acceptEdits` is a
permission mode, not a sandbox.

### Usage and session

The JSON result's `total_cost_usd`, `usage` and `session_id` are printed in the
same shape agentq already extracts for pi, so the job records cost, cache-aware
tokens and the session id:

```text
session : <session_id>
▶ usage: {"usage":{...}}
```

Cache tokens are mapped to the names the queue's usage normalizer reads, and the
record carries `provider: claude` plus the model Claude Code reports, so the ROI
pipeline attributes the spend to the `claudemax` quota path (funded by the
`claudepro2` subscription in `config/roi.config.json`). A result that reports
`is_error` is recorded as a failure even if the process exited 0. Claude Code
keeps its own transcripts under `~/.claude/projects`; the job stores the session
id, not a session file.

### Models

`config/runnables.json` declares `claude/claude-sonnet-5-5`,
`claude/claude-opus-5-5` and `claude/claude-haiku-5-5` on path `claudemax`.
They are **explicit-only**: `modelKey` is `null` until the ROI registry scores
the 5.5 models, so routing reports them as unscored and `--model auto` never
picks them (borrowing an older model's scores would misprice the choice).

To make them routable:

1. add the 5.5 models to the ROI registry so `$AGENTQ_HOME/data/roi-output.json` has a row per
   model (`npm run refresh`);
2. set the runnable's `modelKey` to that row's normalized key
   (`claude-sonnet-5-5`, see `@juanbenjumea/roi-tracker/lib/model-key.js`);
3. confirm with
   `npm run resolve-model -- --check claude/claude-sonnet-5-5 --json` that the
   entry is scored and its quota path has fresh capacity. Until step 2 it
   reports `"eligible": false, "reasons": ["unscored: no ROI score row"]`.

## Usage attribution

Agent session JSONL records include provider, model, token usage, and cost.
Completed jobs write their usage into the queue database's `usage_records`
table, which the ROI pipeline reads. Logs from pre-SQLite local runs can be
imported once into the same `--db`:

```bash
npm run agentq -- import-usage
```

This is the coupling between the two products: the ROI tracker measures which
paths deliver value, while agentq consumes the same quota and path policy for
routing future work.

## Before publishing

`node scripts/scan-personal.js --deny ~/agentq-denylist.txt` (or `AGENTQ_DENY_LIST=<file>`) scans every tracked file for the personal host names, accounts and home paths listed in that out-of-repo deny list and exits 1 printing `file:line` for each hit.
