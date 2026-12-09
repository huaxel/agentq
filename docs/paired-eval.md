# Compare two execution paths on the same work

`paired-eval` is an offline report, not a runner or a routing policy. Start with
one recurring task family and approximately 12 representative cases. Use the
same base revision, task input and independent check for both arms. If you mean
to isolate model quality, hold the harness, tools, reasoning settings and
knowledge fixed. Otherwise describe the result as a comparison of configurations.

1. Before running any cases, freeze a version 1 manifest like
   [`examples/paired-eval/manifest.json`](../examples/paired-eval/manifest.json).
   Record each arm's configuration SHA-256 from an archived description of its
   model, path, harness and settings. For each case record the full Git object ID
   and digests of the exact task input and independent check. Set aside a
   `holdout` split and don't use it to tune the configurations.
2. Collect one result per case and arm. Keep failed attempts, not just good
   patches; don't replace a first attempt with a better rerun. Where possible,
   hide model names and randomize which output the reviewer sees first. Record
   `accepted`, `accepted-with-fixes` or `rejected` for each output using the same
   rubric. Include `recordedUsdMicros` (millionths of a dollar) and
   `reviewerSeconds`; use `null` for an unknown measurement, not `0`.
3. Set `manifestSha256` in the results to the SHA-256 of the exact manifest
   bytes, then compare:

   ```sh
   node bin/paired-eval.js examples/paired-eval/manifest.json examples/paired-eval/results.json
   ```

The report keeps development and holdout separate, lists missing arms, and
compares only complete verdict pairs. A win is a higher verdict, not a lower
price. Each cost or time total uses only the pairs with that measurement present
for **both** arms. If that count is zero the totals are empty sums, not evidence
of zero cost. The example is fictional: it shows a cheaper candidate that needs
more rework on the development case, one holdout tie, and one incomplete pair.

To distinguish delivery from behavior, optionally record `attemptOutcome` on
each run: `protocol-violation`, `no-artifact`, `invalid-artifact` (for example,
an unappliable diff), `unchecked` (usable artifact, no check run),
`check-failed`, or `check-passed`. Record the first blocking stage and use the
frozen check for the check outcome. A supplementary check may inform the
verdict without replacing the frozen check result. The report counts outcomes
only on complete pairs and reports omitted evidence as `unknown`, not failure.

The hash binds the results to a manifest file but does not attest that either
run honored it. Keep the underlying run evidence for review. The report is
descriptive: no significance claim, automatic winner, launch, or routing change.

For a real set of task briefs and calibrated checks, see the three-case
[historical CLI pilot](../examples/paired-eval/cli-pilot/README.md). It is ready
for choosing two configurations, but contains no model runs.

### Before testing the review tie-break

Save the full JSON output of `node bin/agentq.js --no-quota-refresh pick --tier medium --json` from the populated home (use the actual tier and privacy setting). Run `node experiments/routing-disagreement.mjs PICK.json` locally on that file. No queue or provider access is needed for replay. The report compares the current default to the pre-tie-break ordering at `f6762c7`, keeping the eligible set, health, prices and reset times fixed. Removing reviews entirely is **not** an equivalent control: it can also remove eligible models.

`different` identifies a decision worth testing with paired tasks; it is not evidence that the new default is better. `same` means that particular decision cannot distinguish the two policies. `no-eligible-model` means neither arm had a choice. A snapshot is one decision, not a workload frequency estimate. Keep the full pick private if desired; the report contains only model IDs and counts.

### Prepare the pilot packets

Write two **non-secret** configuration descriptions with the exact model,
subscription path, harness and settings for each arm. Then run:

```sh
node bin/paired-eval-prepare.js . examples/paired-eval/cli-pilot baseline.txt candidate.txt experiment-01
```

The output path must not exist. Each `jobs/<case-id>/` holds only a task brief
and a Git archive at its pinned base. Inspect the archive before sharing and
give each arm only its task packet, not the enclosing directory. The
`reviewer/` directory holds the checks, original config descriptions, manifest
and empty results template already bound to the manifest. The manifest is
written last; if preparation fails partway through, treat that directory as
incomplete and choose a new output path. Preparation never runs a task or
acceptance check and does not read the live queue.
