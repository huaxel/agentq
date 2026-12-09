# Historical CLI pilot

Three real `agentq` changes, reconstructed from Git history with small
black-box checks. Each `task.md` is the input and `check.js` is the independent
acceptance check. `cases.json` freezes their hashes and parent commits. The
reference revisions are controls for calibrating the checks, not agent results.

| Case | Base | Reference | What fails on the base |
| --- | --- | --- | --- |
| `cli-help` | `b1aac7c` | `43d4e56` | `review add --help` is rejected |
| `status-table` | `a7dd3bf` | `8651439` | `status --limit` is rejected |
| `status-active` | `8651439` | `b42890a` | `status --active` is rejected |

The bases fail for the expected reasons on Node 24.22.3. The help and active
references pass. The table reference still fails the positive `--kind spec`
assertion: local dispatch overwrote the explicit status filter. The revised
table check passes on the corrected CLI. Both revised status checks accept
alternate wording and reject a behavioral regression (implicit kind filtering
or omitting blocked tasks). Their new digests are for new trials; do not score
an existing manifest with them.

Checks need Node with `node:sqlite` and no provider credentials, package
installation, or service. From the checkout under test, run
`node /absolute/path/to/cli-pilot/<case-id>/check.js`. The status checks use
disposable SQLite files and never read the operator's queue.

For a comparison, use the case rows as `manifest.cases` and fill in the two
real configuration digests as described in [the guide](../../../docs/paired-eval.md).
Give each arm the task text and only the pinned base tree (for example via
`git archive`), not this catalog, the reference commit or the acceptance check.
Keep the archive and checks local and run candidate code only in an isolated
review environment without personal data, credentials, or live queue access.

These are historical replay cases, not a clean generalization benchmark. The
base tree of `status-active` already contains the `status-table` fix, and a
model could recognize published code. `holdout` here means excluded from tuning
for this pilot, not unknown to a provider. No arms, trials, or measured model
outcomes are supplied.
