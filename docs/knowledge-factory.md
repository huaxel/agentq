# Knowledge factory

The store, the CLI, and the reasoning behind both. `kf` turns company operational
knowledge into artifacts an agent can load, verifies them, and records enough evidence
to justify changing them.

Run `node bin/kf.js help`, or `just knowledge` for the gate.

## Why this exists

Company knowledge work fails on agents not because models are weak, but because the
knowledge was never written down, or was written for humans who already shared the
context. Slack threads and wikis are *digital exhaust*: outcome-shaped, audience-shaped,
and silent about the branches that were rejected. An agent reading them fills the blanks
inconsistently and with confidence.

Four consequences drive the design:

1. **Selection is exclusion.** A procedure without a "when this does not apply" section
   gets over-applied, and over-application is the dominant failure once a store is large.
2. **Precision beats coverage.** Adding a wiki to an agent can make it worse, because
   agents act on whatever they read and topically-similar-but-procedurally-irrelevant
   text displaces attention. Hence a declared precedence order and an obligation to cite.
3. **Maintenance dominates capture.** Drifted knowledge is worse than absent knowledge,
   because the agent stops searching. Hence verified dates, TTLs on pointers, and change
   impact so re-verification is proportional to the change rather than unbounded.
4. **Authority cannot be delegated.** A curator can keep knowledge true; only a human can
   say what true means. Autonomy is earned per artifact by the oracle that checks it.

## Artifact kinds

| Kind | Role | Load-bearing fields |
| --- | --- | --- |
| `skill` | how the work is done here | `does_not_apply`, per-step `verify`, `stop_conditions`, `oracle` |
| `fact` | durable domain knowledge | `statement`, `valid_from` (world time), `recorded_at` (system time), `superseded_by` |
| `pointer` | where live data lives | `access_method`, `semantics`, `retrieved_at`, `ttl_days` |
| `deviation` | a scoped override of a standard | `overrides`, `scope`, `reason` |
| `rubric` | what a reviewer checks | `checks[].what`, `checks[].failure_example` |

Two rules that look pedantic and are not:

- A **pointer never carries data**. It carries access method, semantics, and a TTL. A copy
  outlives the rights that permitted it and goes stale silently.
- A **deviation must carry a reason**. The reason is the entire value: agents fail where
  the enterprise standard is right everywhere except one scope.

Artifact ids are kebab-case with no dots or colons. Anything else is an external source
(`bigquery.billing.revenue_daily`, `doc:finance-policy-v4`).

## Layout

```
knowledge/
  artifacts/{skills,facts,pointers,deviations,rubrics}/*.json
  evals/<artifact>.json        frozen cases, pass-k
  evals/bin/*.js               deterministic oracles used by the cases
  fixtures/*.json              inputs for those oracles
  events/events.jsonl          append-only: retrievals, corrections, triage, gaps
  index.json                   derived; rebuild with `kf index`
```

Nothing under `knowledge/` is generated except `index.json`. The event log is the audit
trail and is never rewritten.

## Commands

```
kf validate [--today YYYY-MM-DD]   schema + hygiene, exit 1 on error
kf eval [artifact]                 frozen cases, pass-k semantics
kf detect [--today YYYY-MM-DD]     staleness, contradictions, ambiguity, dead knowledge
kf impact <source|artifact>        dependents plus the evals that must run first
kf lineage <source|artifact>       direct and transitive dependents
kf deps <artifact>                 what it depends on
kf triage --artifact A --cause missing|wrong|unretrieved|misapplied
kf retrieval --artifact A          log a load (feeds dead-knowledge detection)
kf correction --artifact A         log a human correction (feeds recurrence)
kf gap --missing "..." --to P      record a routed question for a human
kf gaps [--all]
kf resolve-gap <gap-id> --by A
kf curate [--open-gaps] [--propose] [--json] [--force]
kf forget <source-ref> [--apply]      retention sweep for a withdrawn source
kf supersede <old-fact> --with <new-fact>
kf tombstone <fact> --reason wrong|retention|superseded [--note N]
kf as-of <fact-key> --at YYYY-MM-DD
kf history <fact-key>
kf draft <artifact|key> [--exec CMD | --reply FILE] [--apply]
kf propose --artifact A --patch F --reason R [--evidence E]...
kf proposals                       proposal queue with status
kf show <proposal>                 field-level diff before anyone commits
kf verify <proposal>               validate delta plus affected evals
kf commit <proposal> [--approve-by X]
kf reject <proposal> [--note N]
kf route                           print the precedence block for a prompt
kf stats                           write mix, deletion hygiene, recurrence
```

Exit codes are meaningful: `validate`, `eval`, `detect`, and `impact` return 1 when they
find something, so they can be used directly in CI or a scheduled job.

## The gate

`npm run check` runs `kf validate && kf eval`. Both are deterministic and clock-free, so
CI never fails merely because time passed.

`kf detect` is deliberately **not** in the gate. Its findings depend on today's date and on
real usage, so it belongs to a scheduled report (`just knowledge-report`), not to a build
that would break because a pointer aged out overnight.

## Planning and routing

`kf curate` turns detector findings into routed work. Detectors say what looks wrong;
planning says who can fix it and what they need, because most knowledge fixes are not
rewriting. Each finding maps to a `needs` class:

| needs | Fixer must bring | Example |
| --- | --- | --- |
| `live-data` | a fresh read of the source | stale pointer |
| `tacit` | a decision only a person holds | two skills with one trigger |
| `authority` | who wins when entries disagree | contradiction, sunset review |
| `eval` | a frozen case harvested from a past correction | skill with no cases |
| `mechanical` | nothing new | verification refresh after a green run |

Two behaviours matter more than the mapping:

- **Dedupe against open work.** Items already covered by an open gap or a live proposal
  are suppressed, so nobody is asked twice.
- **Watermark gating.** The plan fingerprints every finding, not just the untracked ones,
  and records a `curate_run` event. An identical second scan reports "no new signals" and
  opens nothing. Explicit flags (`--open-gaps`, `--propose`, `--force`) override the gate,
  because opening a gap is cheap bookkeeping while a fresh agent run is not.

Only `mechanical` items can become proposals without new information, and only when the
frozen cases pass. A failing verification is a repair, not a refresh, and is refused.

## History, supersession, and forgetting

Forgetting is harder than remembering and most systems skip it. Three operations, all
append-only in spirit:

- **Supersede.** `kf supersede old --with new` marks the old fact `tombstoned` with reason
  `superseded`, links both directions, and records a `supersede` event with a timestamp.
  The old statement stays readable, because past decisions were made under it. Both ends
  must still be active: a fact that already carries a tombstone or an outgoing
  `superseded_by` link is refused as `cannot supersede inactive source fact: id` or
  `cannot use inactive replacement fact: id`, and neither file nor the event log is
  written, so a reversal cannot retire a superseded pair into a cycle. Eligibility is
  about those recorded links, not dates: a replacement whose `valid_from` lies in the
  future is allowed and simply produces a gap until that date arrives.
- **Tombstone.** `kf tombstone f --reason wrong|retention` removes authority while keeping
  the record and the reason. `retention` is the compliance path: a source deletion no
  longer silently leaves knowledge behind.
- **As-of.** `kf as-of arr-definition --at 2026-11-01` answers what this store believed on a
  date, using both clocks: `recorded_at` (when we believed it) and `valid_from` (when it was
  true). This is the capability an audit asks for and the one a post-hoc agent investigation
  needs, and it is why a trace should record the artifact version it read.

A withdrawn source is the other half. `kf forget doc:finance-policy-v4` classifies everything
derived from it and applies only the mechanical part: direct facts are tombstoned with reason
`retention`, while pointers, skills, rubrics, and deviations are returned with the specific
work each needs. Nothing is deleted, so a sweep is auditable and reversible in intent.

Detectors stay precise here on purpose: `depends_on_dead` flags artifacts whose own reference
died, not their whole transitive subtree, so one tombstone does not produce a wall of findings.
The transitive set is a question you ask with `kf impact`.

Superseding is not cleanup, it is a signal. `detect` then reports `depends_on_dead` for
every artifact still pointing at the superseded entry, which is usually the real work: a
skill and a scoped deviation both kept consuming the old definition. Two related false
positives are suppressed by construction: the replacement is not a *dependent* of what it
supersedes, and a linked pair is not a duplicate of itself.

## Drafting

One step genuinely needs a model: proposing a patch when the finding is not mechanically
fixable. That model stays outside the process. `kf draft` emits a bounded evidence bundle,
and `--exec` pipes it to any command that reads stdin and writes a JSON reply:

```sh
kf draft stale_pointer:bigquery-revenue-table --exec ./drafter.sh --apply
```

The bundle contains the finding, the owner, the artifact body with `auth_ref` and friends
redacted, its direct relations, and the recent human corrections that motivate the fix. It
is capped at one artifact, eight related summaries, five corrections, and roughly 2-7 KB in
practice, so drafting cannot quietly become "paste the whole store into a context window".

Replies are validated as strictly as any other input, and these are rejections not repairs:

| Rejection | Reason |
| --- | --- |
| any top-level key outside `patch`, `rationale`, `confidence`, `missing` | chatty output is not reviewable |
| `id`, `kind`, or `version` in the patch | moving knowledge is a new artifact |
| a field the artifact does not already have | the schema is not the model's to invent |
| `owner` reassignment | ownership is an accountability decision |
| rationale under 20 characters | an unexplained diff cannot be reviewed |
| patch over 4 KB | a patch that large is a rewrite |

A draft becomes a `pending` proposal, which means it inherits every transaction refusal:
verification must pass, an `expert` oracle needs `--approve-by`, and a human edit after the
proposal wins. Redaction applies to the request, not the process. `--exec` and frozen eval commands run as trusted local code with the caller’s filesystem permissions and environment. Use `--reply` for an externally isolated drafter; do not run untrusted commands or eval stores with credentials.

## Curator transactions

A curator is a CI pipeline, not a writer. `src/knowledge/curator.js` is the pipeline half:
a model only has to produce `patch` plus evidence, and every safety property stays in code
rather than in a prompt.

The lifecycle is `propose -> verify -> commit | reject`, with five refusals:

| Refusal | Why |
| --- | --- |
| identity fields change (`id`, `kind`) | moving knowledge is a new artifact, not a rename |
| no reason given | an unexplained diff cannot be reviewed, only approved |
| no passing verification | a failed eval or a new validation error blocks the commit |
| `expert` or `judge` oracle without `--approve-by` | autonomy is earned per artifact, by its oracle |
| the artifact changed after the proposal | a human edit wins; the proposal must be rebased |

`--approve-by` records a trusted operator’s assertion, not an authenticated identity. Run the store as a single writer; filesystem write access is trusted. Commit re-runs verification on the final version and provenance before writing.

A commit bumps `version`, refreshes `provenance.verified_at` and `verified_by`, writes
atomically via a temp file and rename, and appends an `artifact_write` event whose actor is
`curator` or `human`. That event is what `kf stats` counts as the background share of
durable writes.

Two verification results are worth distinguishing, and the worked example shows why. A
patch that empties `does_not_apply` still passes its frozen cases, because the cases assert
on behaviour rather than on the artifact text. The validation delta catches it and the
commit is refused. Evals pin behaviour, validate pins structure, and neither alone is
sufficient, which is why both gate the commit.

## Design decisions

**Four-way failure triage.** Every failure is missing knowledge, wrong knowledge,
unretrieved knowledge, or misapplied knowledge. These have opposite fixes, and the default
response in most organizations, "add more knowledge", helps only the first and actively
harms the second and third. `kf triage` prints the correct fix and names the wrong one.

**Oracle decides autonomy.** `deterministic` cases may be committed by a curator.
`expert` cases require a human verdict. `judge`-only cases must never gate autonomous
curation, because the curator would be grading its own homework. Cases marked
`"manual": true` are reported as skipped, never as passed.

**Pass-k, not pass@k.** Knowledge correctness is a reliability claim. A case passes only
when every repetition passes. A case may also require *failure* (`expect_exit: 1`), which
is how a discriminator gets pinned: the EMEA cases fail at 12x annualisation and pass at
13x with the override applied.

**Escalation over improvisation.** Every skill carries `stop_conditions`. The intended
behaviour at the edge is to halt and ask, and `kf gap` records that question against a
named human, so a gap costs a thirty-second answer instead of an archaeology project.

**Gaps are addressed, not just logged.** A flag is a log line. A question routed to an
owner gets answered, and the answer becomes an artifact with provenance.

## What is deliberately not built

- No bundled drafter. The seam and its contract are complete and tested with fixture
  replies; wiring a specific CLI is a one-line `--exec`, and that keeps provider choice,
  credentials, and quota policy out of this module.
- No model judges. Deterministic oracles only, until there are human labels to calibrate a
  judge against.
- No storage backend. JSON in git is the right default at this size: diffable, reviewable,
  and it makes every knowledge change a normal code review.
- No fixed ontology. Contents stay fluid; only the read interface and the
  anti-duplication write rules are fixed.

## Worked example

The seeded store models a monthly revenue report:

- `skills/make-revenue-report` depends on the fetch skill, the ARR definition, the EMEA
  deviation, and the review rubric, so `kf impact arr-definition` names everything that
  must be re-verified when the definition changes.
- `pointers/bigquery-revenue-table` records that the revenue column was renamed and that
  the old name returns nulls rather than erroring, which is the kind of trap exhaust never
  records.
- `deviations/emea-arr-override` records the 13-period fiscal basis and why finance
  approved it.
- `evals/make-revenue-report` pins the discriminator in both directions, so a skill that
  ignores the override fails the gate.
