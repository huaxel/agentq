# Durable executor: recovery probe

An offline experiment against `@earendil-works/pi-durable` 1.8.0, not an installed agentq executor. From this directory run `npm ci --ignore-scripts` and `npm run probe` (tested on Linux, Node 24.22.3). No external provider, credentials, live queue, or running Pi is needed. The submission probe imports agentq's `runVerify` from this repository. Each case opens a fresh SQLite database in its own temporary directory. Only the child worker kills itself.

| After a SIGKILL between marker append and checkpoint commit | Phase invocations | Marker lines | Outcome |
| --- | ---: | ---: | --- |
| Resume with an unconditional append (negative control) | 2 | 2 | completed |
| Resume, check the exact existing marker for this task | 2 | 1 | completed |
| Abort the persisted task before starting recovery | 1 | 1 | aborted |

A third process opens the same database and waits on the original task ID to confirm the terminal state sticks. Aborting does not undo the first effect. The marker is deliberately easy to reconcile; this is not exactly-once execution for arbitrary commands. The test uses a **custom Durable task phase**, not a model submission: ordinary Durable tool calls have their own replay policy. See the [upstream runtime documentation](https://github.com/earendil-works/pi/tree/main/packages/durable).

## Real submission and tool-call recovery

`submission.mjs` uses pi-ai's local scripted provider with Durable's real generation and tool tasks. The parent records the attempt's session path and request ID before starting the worker. On reopening, submitting the same input with the same request ID must return the original submission ID.

| Direct observation | Healthy control | SIGKILL halfway through the unsafe tool |
| --- | --- | --- |
| File contents after recovery | `begin` and `end` | Only `begin`, once |
| Tool result delivered to the next model turn | Success | Error reporting interruption |
| Submission after scripted final reply | `done` | `done` |
| agentq `runVerify` against the artifact | Pass | Fail |

A further reopen must not change the artifact or repeat the final model turn. This tests replay of the original tool call, not whether a real model might choose to issue a **new** call after seeing the error. The verifier is the actual command runner, not an end-to-end queue verdict.

## Live stale worker

`ownership.mjs` pauses a separate process **inside** a Durable phase, recovers the running agentq task, and reclaims it using the same worker name. Only then does the parent release the old worker. Both workers use the real SQLite queue APIs and separate Durable stores. The old worker presents its original token when attempting completion.

| After reassignment | Old worker's marker | Old worker's success report | Replacement |
| --- | --- | --- | --- |
| No effect fence | Written | Refused by agentq | Writes and succeeds |
| Check the current claim at the write | Refused | Refused by agentq | Writes and succeeds |

The probe holds a short `BEGIN IMMEDIATE` transaction across the token/status/lease check and the synchronous append so another claim cannot interleave. This serializes the marker with claim changes; it does **not** make a filesystem write atomic with SQLite on crash. Do not hold the queue transaction across shell commands, model calls, or network effects.

## Two drivers for one claim

`attachment.mjs` requires Linux and util-linux `flock`. It starts the driver in its own process group using `flock --nonblock --no-fork` on a stable per-attempt lock file. The second driver gets exit 73 without reaching `Harness.open`. The holder starts an ordinary Node child in its group, and the test waits for both to be ready before invoking agentq's `cancelJob` in a short-lived process. The driver dies by SIGTERM, its child records SIGTERM and exits, and another driver then acquires the lock and opens the same Durable root. This last open tests lock release, **not** permission to resume cancelled work; the queue claim still needs checking.

This is an advisory local lock: every writer must take it and nobody may unlink or replace its file while an owner exists. The test covers a cooperative child, not an escaped process or one ignoring SIGTERM. In `src/queue/job-state.js`, SIGKILL escalation is an unreferenced timer in the cancelling process; a short-lived CLI does not guarantee delivery of that escalation. Lock release alone does not prove process-tree cleanup.

## Cancellation past the grace period

`containment.mjs` compares the same driver and tool in two launch configurations. It needs Linux, util-linux `unshare`, and permission to create user and PID namespaces. The tool announces readiness after installing its TERM handler. On TERM it schedules a marker six seconds later, beyond `killProcessTree`'s five-second grace period. A separate, short-lived caller invokes the real `cancelJob`.

| Launch | `cancelJob` result | Observed outcome |
| --- | --- | --- |
| Ordinary detached process group | `cancelled: true` | Driver exited; tool wrote the marker. |
| Driver as PID 1 via `unshare --pid --fork --kill-child` in a new user namespace | `cancelled: true` | The inherited output pipe closed without a marker or watchdog expiry. |

This negative control describes the current implementation; revisit it if agentq fixes cancellation. It is not a requirement to preserve the failure. Namespace lifetime gives the local executor a containment primitive independent of a timer in the CLI process. It is not a filesystem sandbox or a rollback mechanism, and this result covers neither remote tool effects nor hosts that disallow user namespaces.

## Verified artifact acceptance under reassignment

`publication.mjs` stages two attempts in separate directories and Git indexes in a disposable repository. Each candidate is a tree object. The producer's file is changed after capture; the verifier runs on a separate checkout of the captured tree. A wrong-answer control fails. Passing trees are retained by object ID, but **only the succeeded queue row names the accepted tree**. No shared branch is advanced.

The queue reassigns the task after the original tree passes verification and before completion. With the same worker name and a different claim token, the stale completion is refused both before and after the replacement succeeds. After reopening SQLite, the result tree resolves in Git to the replacement's verified content, not the dirty working copy. This exercises the trusted coordinator's acceptance boundary, not a distributed transaction, a git merge, or access control for an untrusted verifier. A crash before completion may leave an unaccepted retained candidate; a real artifact store needs a retention policy.

## Scripted end-to-end queue pilot

Run `npm run pilot` here after `npm ci --ignore-scripts`. This is opt-in and disposable: it creates a fresh local SQLite queue and claim directory per case, runs only the bundled faux provider, and removes its fixtures afterward. Requires Git, Linux user/PID namespaces and util-linux `flock`/`unshare`. No changes to the agentq default executor or queue schema.

`SqliteSource.claimById` admits a pinned spec. `executeJob` launches the pilot executor through its normal subprocess contract. A per-claim lock covers the PID namespace and two consecutive driver invocations. The executor checks the current queue token before opening and reopening Durable, and reuses the same request ID, SQLite session, and validated input. The first driver is killed inside the tool before it returns. The second requires the same submission ID, observes the interrupted tool result, and finishes without replaying the append.

The executor snapshots just the fixture artifact into Git and returns the tree-named checkout through `AGENTQ_RESULT`. The runner's fixed verifier checks both the blob in that immutable tree and the bytes in the checkout. The real SQLite sink records the result against the claim. Reopening the queue verifies one attempt, the pinned input digest, the verification exit code, and the stored result's artifact bytes:

| Crash point | Durable final reply | Git artifact | Persisted queue status |
| --- | --- | --- | --- |
| After both lines, before tool result | Done | 10 bytes | `succeeded` |
| Between the two lines | Done | 6 bytes | `unverified` |

Only the Durable driver dies; the queue runner and supervisor survive. This does not establish recovery after losing the supervisor, machine, or disk. The verifier is fixture-specific; it does not bind arbitrary repository contents. The same-user namespace and lock are not a security sandbox for arbitrary tools. Keep this executor off real queues.

## Supervisor loss during a tool call

`npm run supervisor-loss` uses the pilot's real queue and runner. A fault injector outside the namespace waits for the unsafe tool's ready line after its write but before its result. It kills its own `unshare --kill-child` launcher and waits for close, taking down both the namespace's PID 1 (the recovery supervisor) and its live driver. It then invokes the same locked launcher in reattach mode. The agentq runner and fault injector survive. The new supervisor reads the attempt binding from disk, validates the pinned input and lease, and retrieves the original submission by ID; absent state is not permission to submit fresh work.

| Queue state when the new supervisor starts | Observed outcome |
| --- | --- |
| Original claim still current | One claim, one two-line artifact, one interrupted-tool result; verified success persisted. |
| Same worker name, new claim token | Refused before the model observed any result or a candidate was published. The stale runner could not finish or re-pend the replacement; its row remained running with no result. |

This covers one process-crash boundary on the same host with the saved attempt directory. It does not discover abandoned attempts after loss of the queue runner, address a crash during publication, or prove durable storage across a power cut.

## Queue runner loss at publication

`npm run runner-loss` kills the process running `executeJob` at the trusted sink's `finish` boundary. The executor has already exited and verification passed. An experimental table in the **disposable queue only** records the finish payload under the original task, worker and claim token before calling the real sink. New recovery processes get only the queue path. They do not launch Durable or claim another job.

| State at recovery | Result across two fresh recovery processes |
| --- | --- |
| Runner killed before acceptance | Recheck the retained Git blob and checkout with the fixed verifier, then complete under the original claim. Second recovery recognizes the same receipt. |
| Runner killed after sink commit but before returning to `executeJob` | Recognize the accepted attempt and leave the receipt byte-for-byte unchanged. |
| Task reassigned after the verified intent was recorded | Refuse stale intent; replacement stays running with no result. |
| Delivered artifact changed since verification | Refuse publication; no completion event. |

Each success case leaves **one** completion event, not one per restart. This is a process-crash test with an intact queue and attempt directory, one intent per fixture, no callbacks and no billable usage. It does not cover runner loss before an intent exists, live orphan executors, concurrent recovery daemons, power-loss durability, or replay of post-completion side effects. An unpublishable intent is left for operator disposition; it is not retried as model work.

## Paired restart vs resume (offline)

`npm run --silent compare` emits JSON. Requires `git`, `tar`, and a checkout containing commit `f6762c74c9d9ffc1740d4c4d6a81aec480ea4ca0`. The driver exports that revision's source and three real regression suites: capacity, routing, shortlist. Each scripted provider turn chooses the next check from tool results actually in its transcript. Both arms require the same final three passing results. The restart arm uses Durable's memory backend and a fresh conversation on retry; the resume arm reopens the SQLite backend. This isolates persistence policy, **not** Durable vs the production Pi CLI. No agent writes code and no live inference runs.

Four pairs per condition, alternating arm order. The interrupted driver dies just before running the next replay-safe check. Time includes driver process startup, checks and recovery, but excludes extracting the common checkout. The event log counts successful suite executions and provider invocations across both processes; it is not shown to the model. [Raw measurements](paired-results.json):

| Completed checks before kill | Suite runs (restart / resume) | Scripted provider calls (restart / resume) | Median paired time saved by resume |
| --- | --- | --- | ---: |
| No kill | 3 / 3 | 4 / 4 | −15 ms |
| 1 of 3 | 4 / 3 | 6 / 4 | 98 ms |
| 2 of 3 | 5 / 3 | 7 / 4 | 194.5 ms |

Every interrupted pair finished faster with resume in this sample. The counts are more informative than these small timings: committed results survived, so they did not need another tool run or model request. This does not estimate subscription savings, production interruption frequency, or whether a real restarted agent would discover usable artifacts instead of redoing the checks. The benchmark is opt-in and has no timing threshold in CI.

## Runner loss with a live executor

`npm run orphan` kills the real queue runner between the tool’s two writes, before verification. A fresh `flock` contender finds the attempt lock busy **after** the runner has exited. With the original claim still current, releasing the tool leaves a candidate tree, but nobody verifies or accepts it. With reassignment to the same worker name, the old tool still writes the second line in its private directory. The old supervisor then refuses to resume the driver; no candidate tree appears and the replacement remains running. Neither case produces a queue result.

Recovery rule for the pilot: a busy attempt lock means **do not start another driver**. A free lock is not permission to accept a candidate: check claim identity and verify the artifact. This probe observes the orphan to exit; it does not implement a recovery service or stop external effects.

## Adopt a finished orphan candidate

`npm run adopt` repeats the mid-write runner kill, then invokes fresh recovery processes under the executor’s nonblocking lock. Recovery reads the claim binding from the fixture queue, not the executor’s stdout. While the tool is alive, recovery returns busy. Once the executor exits, recovery reads the original runner result slot, confines the candidate view to the claim directory, runs the fixed two-line artifact verifier, then calls the SQLite sink with the original claim. An unobserved executor exit code remains null.

The current claim produced one verified completion across two recovery invocations. Damaging the checkout or reassigning the claim **after** the candidate existed produced zero. Recovery does not call Durable or the provider. The runner awaits the optional `recordExecutorLaunch` sink hook before spawning the executor. The experimental sink records the attempt ID, exact result path and freshness timestamp under the live claim in SQLite. Recovery never lists sibling slots. A valid sibling result does not interfere with adoption; if the recorded result is removed, recovery refuses even though the sibling is intact. A launch record is intent, not proof the child started. These are cooperative, local fixture processes, not hostile writers or a production recovery daemon.

## Runner death between launch intent and executor entry

`npm run launch-gap` exercises both orderings. For journaled fixture launches, one conditional SQLite update changes `prepared` to either `entered` (trusted supervisor, before opening Durable) or `withdrawn` (recovery). It matches the claim, directory, result slot and current lease. After a runner kill immediately after intent commit, withdrawal won; even a deliberately delayed launch with the original valid inputs failed before session creation. In the mid-tool control, entry had won and withdrawal failed despite the runner being dead. Neither transition requeues a task.

This records **permission to start model work**, not proof of provider usage. A crash just after `entered` still requires reconciliation. This guard applies only to the journaled experiment, not arbitrary tools, worktree setup or production executors.

## Native Pi counterfactual

`npm run native-session -- /absolute/path/to/pi/dist/bundle/cli.js` starts a loopback-only scripted OpenAI-compatible provider, creates disposable Pi profiles, and runs the actual Pi CLI (`1.8.0` tested). It uses the same `--model`, named `--session`, print mode, and repeated stdin prompt pattern as `pi-task.sh`; it does not run the shell wrapper or queue recovery. Only the built-in read tool is enabled. The provider requests a read unless the conversation already contains the tool result with a random value known to the fixture. The process is killed when the next request contains that value, before the provider replies. Both arms preserve the workspace.

| Second Pi process | Prior tool result on its first request | Read calls over both processes | Provider requests including interrupted request |
| --- | --- | ---: | ---: |
| New session file | No | 2 | 4 |
| Original session file | Yes | 1 | 3 |

Both answers contained the correct random value. This cut tests reuse of **completed** work, not interruption inside a tool, exactly-once effects, model quality, or billed usage. The script runs separately from `probe` because it requires an installed Pi CLI.

## Decision

**Keep native Pi for ordinary queue jobs.** The earlier paired comparison measured Durable against an empty conversation. Its avoided repeats are real, but are not evidence of an advantage over reopening the named session that `pi-task.sh` already writes. Prefer preserving the original session for an authorized same-attempt continuation; do not blindly restart a stale claim. Keep Durable experimental for jobs that actually require submission identity, explicit waits or interrupted-tool reconciliation. No default migration or P4 dependency is justified by these measurements.

A pre-resume claim check plus a fenced completion is insufficient: the control can still change a shared checkout. For a live adapter, isolate each claim's worktree and session; fence publication of its verified artifact, and ensure cancellation contains any already-running processes. Use the per-claim token even when the worker name is unchanged. For a Linux pilot, use attempt-scoped process containment rather than treating `cancelled: true` as proof that tools stopped. The scripted pilot now exercises the combined path for a driver crash. The paired regression workload shows repeated work saved after interruption, not enough evidence to change the default. Prioritize jobs with costly completed steps and observed interruptions; measure real provider usage before drawing a quota conclusion. Supervisor loss mid-tool is covered for the same host and a surviving queue runner. Queue-runner death across the verified finish/commit boundary is covered by the experimental intent journal. Mid-tool runner loss can leave a live executor and, under a current claim, an unverified candidate. Explicit adoption is tested for the trusted fixture with competing result slots. Discovery, retention and production recovery policy remain unresolved. No production executor takes the experimental lock.
