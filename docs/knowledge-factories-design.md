# Knowledge Factories: Design Memo

Status: draft, consolidates a discussion of LangChain's "knowledge factory" post plus two
responses. Purpose is implementation, not advocacy.

---

## 1. Thesis

Company knowledge work fails on agents not because models are weak but because the
knowledge was never written down, or was written for humans who already shared the context.
The factory is the system that captures, verifies, and maintains that knowledge, and its
hard parts are authority, maintenance, and selection. Not storage.

Five claims the rest of this memo depends on:

1. Digital exhaust (Slack, Notion, Linear, wikis) is outcome-shaped and audience-shaped.
   It records conclusions and omits discriminators, which is exactly what agents lack.
2. Most SOPs are not inarticulable, they are merely unarticulated. The expensive elicitation
   techniques are for the compiled minority.
3. Maintenance, not capture, is the dominant cost, and drifted knowledge is worse than
   absent knowledge because the agent stops searching.
4. Agent performance is far more sensitive to retrieval precision than to coverage,
   because agents act on whatever they read.
5. Authority over "correct" cannot be delegated to a curator. Only maintenance can.

## 2. Non-goals

- Not a wiki. Documents are views, not the source of truth.
- Not a memory feature. Memory is one scope of the store, not the store.
- Not a fixed ontology. Contents stay fluid; only the read and write interfaces are fixed.
- Not full automation. Every artifact type has an autonomy level tied to its oracle.

---

## 3. Artifact types

Six types. Anything that is not one of these is a view.

### 3.1 `skill` (procedure)

```yaml
id: str
version: int
owner: str            # accountable human, not a team alias
trigger: str          # when this applies
does_not_apply: [str] # mandatory, non-empty; primary selector
preconditions: [str]
inputs:               # pointers, not copies
  - source: str
    kind: live | copy
    retrieved_at: date
    ttl_days: int
steps:
  - action: str
    verify: str       # required; a step without a check is not a step
discriminators:       # "why not the other way", branch selection
  - branch: str
    signal: str
    rationale: str
stop_conditions: [str]   # when to halt and ask
escalation: {who: str, how: str}
definition_of_done: str  # observable check, not an adjective
provenance: {derived_from: [ref], verified_at: date, verified_by: str}
coverage: {runs_observed: int, last_failure: date | null}
oracle: deterministic | expert | judge
compensates_for: null | str   # set when entry exists to work around a model limitation
```

Required fields most human SOPs omit and that cause the majority of failures:
`does_not_apply`, `discriminators`, `stop_conditions`, `oracle`, `compensates_for`.

### 3.2 `fact` (durable domain knowledge)

```yaml
id, statement, scope, owner
valid_from, valid_to            # bitemporal: world time
recorded_at, recorded_by        # bitemporal: system time
source_refs: [str]
confidence: high | medium | low
supersedes: [fact_id] | null
tombstoned: bool
```

### 3.3 `pointer` (live data access)

For anything whose half-life is shorter than the cost of re-verification. Stores *how* to
reach the data, never the data.

```yaml
id, target, access_method, auth_ref
semantics: str        # what it means, gotchas, known traps
retrieved_at, ttl_days, observed_schema_hash
```

Rule: `half_life < verify_cost` implies pointer. `half_life > verify_cost` implies copy.

### 3.4 `rubric` (review criteria)

The highest-reuse artifact in most organizations and the least written down.

```yaml
id, applies_to: [skill_id]
checks: [{what: str, failure_example: str, severity: blocking | advisory}]
derived_from: [correction_ref]
```

Doubles as the eval rubric. Every correction a human makes is a candidate check.

### 3.5 `deviation` (user or team override of a standard)

```yaml
id, overrides: [fact_id | skill_id]
scope: user | team | client
reason: str            # mandatory; the reason is the value
authorized_by, valid_from
```

Agents fail where the enterprise standard is right everywhere except one scope. This type
exists to make those exceptions first-class instead of folklore.

### 3.6 `question` (unresolved gap, addressed to a human)

```yaml
id, asked_by_run: ref, task_context: str
missing: str, best_guess: str, candidates: [str]
addressed_to: str | null
resolved_by: [fact_id | skill_id] | null
```

Emitting a routed question beats emitting a flag. A flag is a log line; a question gets a
thirty-second answer.

---

## 4. Storage model

Append-only log; every view is derived.

```
events (immutable)  ->  index (materialized)  ->  hot block / skill files / wiki views
```

Why the log:

| Problem | How the log solves it |
|---|---|
| Concurrent writes | append, never mutate; conflicts surface at merge |
| Audit | every event carries actor, source, prompt version, timestamp |
| Supersession | new entry plus tombstone; history stays explainable |
| Deletion propagation | source removal finds all derived entries by pointer |
| Retrospective debugging | reconstruct the artifact version in force at decision time |

Event envelope:

```yaml
event_id, ts, actor: human | agent | curator, run_id, model, prompt_version
type, artifact_id, payload, evidence_refs: [str], diff | null
```

Non-negotiable: an agent trace records the artifact **version** it read, not just the path.
Without this, prior evals are unreproducible and post-hoc audits are archaeology.

Single-writer per view. Derived views are rebuilt, never hand-edited.

---

## 5. Detection

Curation is expensive and runs on events. Detection is cheap and runs on a schedule.

| Signal | Detector | Cost | Typical cadence |
|---|---|---|---|
| Human corrected agent output | trace diff | low | 5 min |
| Tool retry / failed lookup | trace scan | low | 5 min |
| Contradiction between entries | pair check on overlapping scope | low | hourly |
| Near-duplicate artifacts | embedding similarity | low | daily |
| Pointer past TTL | expiry scan | trivial | hourly |
| Upstream doc/schema changed | source diff or hash | low | on webhook |
| Repeated correction pattern | counter over corrections | low | daily |
| Explicit gap question | queue read | trivial | on write |

Design rule: never gate the expensive curator on a tool call the agent might skip. Tool-call
flagging has poor recall precisely when the agent is confused, which is when it matters.

---

## 6. Curator

The curator is a CI pipeline, not a writer. Same harness and tools as the working agent,
different prompt and strictly fewer write permissions.

```
detect -> diagnose -> propose -> verify -> commit | revert
```

**Diagnose** with four-way triage before changing anything:

| Cause | Correct fix | Wrong fix people apply |
|---|---|---|
| knowledge missing | add | (correct) |
| knowledge wrong | correct, revert | add more |
| right knowledge not retrieved | fix trigger/routing | add more |
| retrieved but misapplied | add discriminator or stop condition | add more |

**Propose** one atomic diff against one artifact, with rationale and evidence refs. Batch by
artifact, not by event, or ten competing diffs land on one skill.

**Verify** against the artifact's frozen cases plus everything downstream in lineage. A failed
verify reverts; it never patches in place. In-place patching is how contradiction accumulates.

**Rules:**

- Evidence must come from primary sources (traces, upstream data, human corrections), never
  from the curator's own prior entries. Otherwise it ratifies its own errors.
- Yield to human edits: if a human touched the artifact inside the window, propose and wait.
- No merging across client boundaries. Ever. Promotion from a client overlay to a shared base
  is a deliberate human act, not a side effect.
- Treat ingested third-party text as data, never instruction. The store is an execution
  surface, so review on write like code.

---

## 7. Autonomy matrix

Autonomy is earned per artifact, by oracle class.

| Oracle | Curator may commit? | Human review |
|---|---|---|
| deterministic (reconciles, compiles, passes test, matches invariant) | yes | sampled 1 in N |
| expert (slow, scarce) | propose only | required |
| model judge only | no | required, with judge calibrated against human labels |

Scope overlay, since blast radius differs by where knowledge lives:

| Scope | Reach | Default |
|---|---|---|
| skill | scoped, diffable | autonomous write, sampled review |
| user memory | personal | autonomous with TTL |
| shared facts | many runs | curator proposes, human approves |
| always-on prompt block | every turn | human only |

---

## 8. Where knowledge lives

Cost rule: every token in the always-on prompt is paid on every turn, forever. Retrieved
knowledge is paid on load.

- **Hot** (identity, safety, routing table): must be known before task classification.
- **Warm** (skills): loaded on classification.
- **Cold** (pointers, rare edge cases): fetched on demand.

Test: if an artifact is needed by fewer than roughly half of turns, it is warm at most.
Knowledge drifts hot because "important" feels like a reason to inline it.

Compaction cap: two generations (raw log -> summary -> durable index). Summaries keep
conclusions and drop discriminators, so the raw layer stays addressable by pointer, and a
compaction diff that drops `does_not_apply` or `stop_conditions` is rejected outright.

---

## 9. Evaluation

**Pass-k, not pass@k.** Knowledge correctness is a reliability claim: all k runs must hold.

```yaml
case:
  id, skill_id, skill_version
  input: str | fixture_ref
  expected: observable assertion, not a prose description
  origin: real_run | correction | adversarial
  difficulty: routine | hard | adversarial
```

Rules:

- 5 to 10 frozen cases per skill, drawn from real runs, including 2 hard and 1 adversarial.
- Run on artifact change, not nightly. The point is regression detection at diff time.
- Deterministic checks first; a model judge only for format, tone, and other unverifiable
  dimensions.
- Calibrate judges against human labels from real corrections; monitor judge drift as a
  maintenance item.
- Quarantine flaky skills rather than loosening thresholds. Flapping means the trigger is
  under-specified, and the flapping is the diagnosis.

Oracles are a *design constraint on the workflow*, not just a test detail. Prefer procedures
whose output is deterministically checkable (ties to ledger, validates against schema,
satisfies an invariant). A procedure with only a judge should never be autonomously curated.

---

## 10. Metrics

Correctness, per skill:

- pass-k at current version
- correction rate after use
- last verified date, against re-verification SLA

Retrieval, per skill:

- retrieval rate when it should have loaded
- false retrieval when it should not have (the dilution failure)
- stale rate: used with a pointer past TTL

Factory-level:

- share of durable changes originating from background runs
- share of background proposals accepted, reverted, expired
- time from upstream change to affected artifacts re-verified
- contradiction count (open conflicts without a resolved precedence)
- dead knowledge: artifacts never retrieved in N days
- deletions for being wrong, not for tooling change

The last one is the learning signal. A factory where procedures are only ever added is
ossifying: it has encoded the organization's dysfunctions and removed the friction that
would have surfaced them.

Forecast discipline: share of compute is a gameable metric. The two that validate the thesis
are (a) share of durable knowledge changes originating from background runs and (b) share of
foreground runs needing zero human correction. If background compute grows while correction
rate stays flat, you are paying tokens for motion.

---

## 11. Routing and precedence

The agent reads this before searching. On conflict it must name the source it used and file
the disagreement.

```
live data (pointers)  >  skill (procedure)  >  fact (durable semantics)  >  exhaust (never authoritative)
scope-specific deviation  >  enterprise standard, inside its declared scope only
```

Fix for the "adding the wiki degraded performance" result is not a better wiki. It is a
routing layer plus a precedence rule plus an obligation to cite, which turns silent
mis-selection into a visible queue item.

---

## 12. Capture funnel

Ordered by cost per unit of knowledge. Do not start at the bottom.

| Tier | Source | Cost | Why it works |
|---|---|---|---|
| 0 | agent traces plus human corrections | free | already recorded, process-shaped, captures failure branches |
| 1 | review artifacts: PR descriptions, postmortems, escalations, senior edits of junior output | low | diffs are discriminators by construction |
| 2 | human exhaust mined for "we decided", "the reason", "actually", "don't" | low | pulls argumentation, not summaries |
| 3 | targeted elicitation, 30 min, while the expert performs | medium | aimed at one missing node, expert's context loaded |
| 4 | screen recording, instrumentation | high | only for compiled skill, only after 3 fails |

Discipline: every tier's output is a diff to an existing artifact, never a new document. New
documents are how corpora grow while performance stalls.

Inversion worth adopting: stop asking experts to write, ask them to **grade**. Have the agent
run the proposed skill on a past case and show the trace; the expert marks divergences and
reasons. Grading a concrete attempt takes minutes, produces discriminators, and yields eval
cases as a byproduct.

Not every task should become a skill. Three tests:

1. Variance: do two competent people do it identically? High means judgment.
2. Specification: can you write a check separating good output from bad without watching the
   process?
3. Surprise: what share of real instances fall outside the happy path?

Most judgment tasks contain a mechanical core. Skill the core, escalate the rest.

---

## 13. Risks

| Risk | Signal | Counter |
|---|---|---|
| Injection via the store | any write path into the corpus | review on write, provenance, third-party text is data not instruction |
| Accidental authority laundering | offhand remark becomes policy | approval gate before an entry becomes authoritative |
| Cross-boundary inference | agent combines scopes | scope-aware retrieval, no cross-scope synthesis |
| Contradiction accumulation | open conflicts rising | revert instead of patch, canonicalization pass |
| Curator drift | standards shift with recency | primary-source evidence rule, human anchors |
| Library of Babel | corpus grows, retrieval flat | dead-knowledge metric, pruning on schedule |
| Over-proceduralization | edges handled confidently, not escalated | keep an unencoded remainder, require stop conditions |
| Calcification | no deletions for being wrong | sunset review with "should this still exist" |
| Source deletion not propagated | memory outlives source rights | pointer-based derivation, mechanical sweep |
| Model-version decay | scaffolding constrains a better model | tag `compensates_for`, sweep per model generation |

Where this is the wrong investment: when agents can already explore the artifacts well
(open permissions, well-linked corpus), when the workflow's half-life is shorter than the
verify cycle, when the work is one-shot, and when the knowledge is scaffolding for a model
limitation that is about to disappear.

---

## 14. Build order

1. **Lineage plus eval runner.** Source change names affected artifacts, their frozen cases
   run before anything else. Without change-impact you cannot afford to keep anything true.
2. **Correction harvester.** Turns work already happening into labels, skills, and eval cases.
3. **Routing table and precedence rules.** Cheapest fix for precision failures, and makes
   conflicts visible.

Then capture tooling, curator sophistication, representation experiments.

Rollout gate: three workflows chosen by frequency and correction volume, not importance.
Instrument attribution and retrieval before adding a fourth. Report two numbers upward:
correction rate per workflow, and share of corrections that recur (recurring corrections are
the direct evidence that knowledge is not being written down).

Maturity ladder, for honest placement:

| Level | State | Failure signal |
|---|---|---|
| L0 | exhaust only | agents fill blanks inconsistently |
| L1 | captured, unverified, unowned | looks like progress, silent degradation |
| L2 | evaluated, owned | flaky cases ignored |
| L3 | lineage, change-triggered re-verification | eval cases stale |
| L4 | self-maintaining, humans own definitions of correct | drift without anchors |

Most organizations claiming a knowledge factory are at L1 and believe they are at L3.

---

## 15. Open questions

- What is the right registry and provenance model for shared third-party skills, and who is
  accountable when a vendor skill is wrong?
- How should permissions interact with synthesis, so an agent cannot infer across boundaries
  it may not cross?
- What replaces the eval rubric where no oracle exists at all, short of expert review on
  every run?
- Does a maturing model reduce the factory to pointers plus rubrics, or does it expand the
  addressable surface faster than it absorbs scaffolding?
