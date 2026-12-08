'use strict';
/**
 * kf — knowledge factory CLI.
 *
 * Usage:
 *   kf validate [--today YYYY-MM-DD]     schema and hygiene rules, exit 1 on error
 *   kf index                             rebuild the derived index
 *   kf deps <artifact>                   what it depends on
 *   kf lineage <source|artifact>         what depends on it
 *   kf impact <source|artifact>          dependents plus the evals that must run
 *   kf eval [artifact]                   run frozen cases, pass-k semantics
 *   kf detect [--today D]                cheap detectors, exit 1 on error
 *   kf curate [--open-gaps] [--propose]  route findings to owners, watermark-gated
 *   kf propose --artifact A --patch F    one diff, verified before it lands
 *   kf show | verify | commit | reject <proposal>
 *   kf proposals                         proposal queue with status
 *   kf triage --artifact A --cause C     four-way failure attribution
 *   kf retrieval --artifact A            log a load (feeds dead-knowledge)
 *   kf correction --artifact A           log a human correction (feeds recurrence)
 *   kf gap --missing "..."               record a routed question for a human
 *   kf gaps [--all]                      open gap queue
 *   kf resolve-gap <gap-id> --by X       close a gap
 *   kf route                             print the precedence block for a prompt
 *   kf stats                             factory health
 *
 * Every command takes --root to point at a store other than knowledge/.
 */

const path = require('node:path');
const { parseArgs } = require('node:util');

const { loadEvalCases, loadStore, writeIndex } = require('./store.js');
const { summarize: summarizeValidation, validate } = require('./validate.js');
const { dependencies, impactReport, sources } = require('./lineage.js');
const { runEvals, summarize: summarizeEvals } = require('./evals.js');
const { detect } = require('./detect.js');
const events = require('./events.js');
const { buildPromptBlock } = require('./route.js');
const curator = require('./curator.js');
const curate = require('./curate.js');
const draft = require('./draft.js');
const history = require('./history.js');
const retention = require('./retention.js');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const DEFAULT_ROOT = path.join(__dirname, '..', '..', 'knowledge');

function pad(text, width) {
  const value = String(text);
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function printRows(rows, headers) {
  if (rows.length === 0) return;
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  console.log(headers.map((h, i) => pad(h, widths[i])).join('  '));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(row.map((c, i) => pad(c, widths[i])).join('  '));
}

function cmdValidate(store) {
  const findings = validate(store);
  const summary = summarizeValidation(findings);
  for (const finding of findings) {
    console.log(finding.severity.toUpperCase() + '  ' + finding.id + '  ' + finding.message);
  }
  console.log('');
  console.log(summary.errors + ' error(s), ' + summary.warnings + ' warning(s) across ' + store.artifacts.size + ' artifacts');
  return summary.ok ? 0 : 1;
}

function cmdIndex(store) {
  const target = writeIndex(store);
  console.log('wrote ' + path.relative(process.cwd(), target) + ' (' + store.artifacts.size + ' artifacts)');
  return 0;
}

function cmdDeps(store, id) {
  if (!store.artifacts.has(id)) {
    console.error('unknown artifact: ' + id);
    return 2;
  }
  const rows = dependencies(store, id).map((dep) => [dep.kind, dep.ref]);
  printRows(rows, ['kind', 'ref']);
  return 0;
}

function cmdLineage(store, ref) {
  const report = impactReport(store, ref, loadEvalCases(store));
  if (report.direct.length === 0 && report.transitive.length === 0) {
    console.log('nothing depends on ' + ref);
    return 0;
  }
  printRows(
    [...report.direct.map((id) => ['direct', id]), ...report.transitive.map((id) => ['transitive', id])],
    ['distance', 'artifact'],
  );
  return 0;
}

function cmdImpact(store, ref) {
  const cases = loadEvalCases(store);
  const report = impactReport(store, ref, cases);
  console.log('change: ' + ref);
  console.log('affected: ' + (report.direct.length + report.transitive.length));
  if (report.evals.length > 0) {
    console.log('evals to run first: ' + report.evals.join(', '));
  }
  if (report.unguarded.length > 0) {
    console.log('affected but unguarded (no frozen cases): ' + report.unguarded.join(', '));
  }
  if (report.direct.length + report.transitive.length === 0) {
    console.log('note: no artifact depends on this source, so a change is invisible to the store');
  }
  return report.unguarded.length === 0 ? 0 : 1;
}

function cmdEval(store, filter) {
  const results = runEvals(store, loadEvalCases(store), filter);
  for (const result of results) {
    const label = result.ok === null ? 'NO-CASES' : result.ok ? 'PASS' : 'FAIL';
    console.log(pad(label, 9) + result.artifact);
    if (result.reason) console.log('         ' + result.reason);
    for (const testCase of result.cases || []) {
      const caseLabel = testCase.ok === null ? 'skipped' : testCase.ok ? 'ok' : 'FAILED';
      console.log('         ' + pad(caseLabel, 8) + testCase.id + (testCase.failedRun ? ' (run ' + testCase.failedRun + '/' + testCase.runs + ')' : ''));
      for (const problem of testCase.problems || []) console.log('           - ' + problem);
      if (testCase.output) console.log('           output: ' + testCase.output.replace(/\n/g, ' | ').slice(0, 300));
    }
  }
  const summary = summarizeEvals(results);
  console.log('');
  console.log(summary.artifacts + ' artifact(s), ' + summary.failed.length + ' failing, ' + summary.unguarded.length + ' without cases');
  return summary.ok ? 0 : 1;
}

function cmdDetect(store, options) {
  const findings = detect(store, options);
  const rows = findings.map((f) => [f.severity, f.code, f.id, f.detail]);
  printRows(rows, ['sev', 'code', 'artifact', 'detail']);
  const errors = findings.filter((f) => f.severity === 'error');
  console.log('');
  console.log(findings.length + ' finding(s), ' + errors.length + ' error(s)');
  for (const finding of findings) console.log('  ' + finding.code + ': ' + finding.fix);
  return errors.length === 0 ? 0 : 1;
}

function cmdTriage(root, options) {
  const cause = options.cause;
  const record = events.recordTriage(root, options.artifact, cause, {
    run: options.run || null,
    note: options.note || null,
  });
  const spec = events.CAUSES[cause];
  console.log('recorded ' + record.type + ' for ' + record.artifact + ': ' + cause);
  console.log('  fix: ' + spec.fix);
  console.log('  typical wrong fix: ' + spec.wrong_fix);
  return 0;
}

function cmdGaps(root, all) {
  const open = events.gaps(root, Boolean(all));
  if (open.length === 0) {
    console.log('no open gaps');
    return 0;
  }
  printRows(
    open.map((g) => [g.gap_id, g.resolved ? 'closed' : 'open', g.addressed_to || '-', g.missing]),
    ['gap', 'state', 'addressed_to', 'missing'],
  );
  return 0;
}

function cmdStats(store) {
  const counts = new Map();
  for (const artifact of store.artifacts.values()) {
    counts.set(artifact.kind, (counts.get(artifact.kind) || 0) + 1);
  }
  printRows(
    [...counts.entries()].sort().map(([kind, count]) => [kind, count]),
    ['kind', 'count'],
  );

  const log = events.read(store.root);
  const writes = log.filter((event) => event.type === 'artifact_write');
  const curatorWrites = writes.filter((event) => event.actor === 'curator');
  const backgroundShare = writes.length === 0 ? 0 : Math.round((curatorWrites.length / writes.length) * 100);
  const tombstones = log.filter((event) => event.type === 'tombstone');
  const wrongDeletions = tombstones.filter((event) => event.reason === 'wrong');

  console.log('');
  console.log('durable writes: ' + writes.length + ' (' + backgroundShare + '% from background runs)');
  console.log('deletions for being wrong: ' + wrongDeletions.length + (wrongDeletions.length === 0 ? '  <- no pruning means no learning' : ''));

  const corrections = events.correctionCounts(store.root);
  const recurring = [...corrections.entries()].sort((a, b) => b[1] - a[1]);
  if (recurring.length > 0) {
    console.log('');
    printRows(recurring, ['artifact', 'corrections']);
    console.log('recurring corrections are the direct evidence that knowledge is not being written down');
  }

  const triaged = events.triages(store.root);
  if (triaged.length > 0) {
    const byCause = new Map();
    for (const event of triaged) byCause.set(event.cause, (byCause.get(event.cause) || 0) + 1);
    console.log('');
    printRows([...byCause.entries()].sort(), ['cause', 'count']);
  }

  console.log('');
  const external = sources(store);
  console.log('external sources: ' + (external.length === 0 ? 'none declared' : ''));
  for (const source of external) console.log('  ' + source.ref + ' -> ' + source.dependents.join(', '));
  return 0;
}

const USAGE = [
  'kf validate | index | route | stats',
  'kf deps <artifact>',
  'kf lineage <source|artifact>',
  'kf impact <source|artifact>',
  'kf eval [artifact]',
  'kf detect [--today YYYY-MM-DD]',
  'kf curate [--today D] [--open-gaps] [--propose] [--json] [--force]',
  'kf draft <artifact|key> [--exec CMD | --reply FILE] [--apply] [--json]',
  'kf supersede <old-fact> --with <new-fact>',
  'kf tombstone <fact> --reason wrong|retention|superseded [--note N]',
  'kf as-of <fact-key> --at YYYY-MM-DD',
  'kf history <fact-key>',
  'kf forget <source-ref> [--apply] [--reason retention|wrong] [--note N]',
  'kf propose --artifact A --patch FILE --reason R [--evidence E]... [--by curator]',
  'kf proposals',
  'kf show <proposal>',
  'kf verify <proposal>',
  'kf commit <proposal> [--approve-by X]',
  'kf reject <proposal> [--note N]',
  'kf triage --artifact A --cause missing|wrong|unretrieved|misapplied [--run R] [--note N]',
  'kf retrieval --artifact A [--run R]',
  'kf correction --artifact A [--run R] [--note N]',
  'kf gap --missing TEXT [--to PERSON] [--guess TEXT] [--run R]',
  'kf gaps [--all]',
  'kf resolve-gap <gap-id> --by ARTIFACT',
  '',
  'common: --root PATH (default knowledge/)',
].join('\n');

function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      today: { type: 'string' },
      artifact: { type: 'string' },
      cause: { type: 'string' },
      run: { type: 'string' },
      note: { type: 'string' },
      missing: { type: 'string' },
      to: { type: 'string' },
      guess: { type: 'string' },
      by: { type: 'string' },
      all: { type: 'boolean' },
      force: { type: 'boolean' },
      json: { type: 'boolean' },
      'open-gaps': { type: 'boolean' },
      propose: { type: 'boolean' },
      with: { type: 'string' },
      at: { type: 'string' },
      exec: { type: 'string' },
      reply: { type: 'string' },
      apply: { type: 'boolean' },
      patch: { type: 'string' },
      reason: { type: 'string' },
      evidence: { type: 'string', multiple: true },
      'approve-by': { type: 'string' },
      'verify-sla-days': { type: 'string' },
      'dead-after-days': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  const command = positionals[0] || 'help';
  const root = values.root ? path.resolve(values.root) : DEFAULT_ROOT;
  const store = loadStore(root);

  if (values.help || command === 'help') {
    console.log(USAGE);
    return 0;
  }

  switch (command) {
    case 'validate':
      return cmdValidate(store);
    case 'index':
      return cmdIndex(store);
    case 'deps':
      return cmdDeps(store, positionals[1]);
    case 'lineage':
      return cmdLineage(store, positionals[1]);
    case 'impact':
      return cmdImpact(store, positionals[1]);
    case 'eval':
      return cmdEval(store, positionals[1]);
    case 'detect':
      return cmdDetect(store, {
        today: values.today,
        verifySlaDays: values['verify-sla-days'] ? Number(values['verify-sla-days']) : undefined,
        deadAfterDays: values['dead-after-days'] ? Number(values['dead-after-days']) : undefined,
      });
    case 'triage':
      if (!values.artifact || !values.cause) {
        console.error('triage needs --artifact and --cause');
        return 2;
      }
      return cmdTriage(root, values);
    case 'retrieval':
      if (!values.artifact) {
        console.error('retrieval needs --artifact');
        return 2;
      }
      events.recordRetrieval(root, values.artifact, { run: values.run || null });
      return 0;
    case 'correction':
      if (!values.artifact) {
        console.error('correction needs --artifact');
        return 2;
      }
      events.recordCorrection(root, values.artifact, { run: values.run || null, note: values.note || null });
      return 0;
    case 'gap': {
      if (!values.missing) {
        console.error('gap needs --missing');
        return 2;
      }
      const record = events.recordGap(root, {
        missing: values.missing,
        addressed_to: values.to || null,
        best_guess: values.guess || null,
        run: values.run || null,
      });
      console.log('recorded ' + record.gap_id + ' for ' + (record.addressed_to || 'unassigned'));
      return 0;
    }
    case 'gaps':
      return cmdGaps(root, values.all);
    case 'resolve-gap': {
      const gapId = positionals[1];
      if (!gapId || !values.by) {
        console.error('resolve-gap needs <gap-id> and --by <artifact>');
        return 2;
      }
      events.resolveGap(root, gapId, values.by);
      console.log('closed ' + gapId + ' with ' + values.by);
      return 0;
    }
    case 'propose': {
      if (!values.artifact || !values.patch || !values.reason) {
        console.error('propose needs --artifact, --patch, and --reason');
        return 2;
      }
      try {
        const patch = JSON.parse(require('node:fs').readFileSync(values.patch, 'utf8'));
        const proposal = curator.createProposal(store, {
          artifact: values.artifact,
          patch,
          reason: values.reason,
          evidence: values.evidence || [],
          created_by: values.by || 'curator',
        });
        console.log('created ' + proposal.id + ' touching ' + curator.touchedFields(proposal).join(', '));
        return 0;
      } catch (err) {
        console.error('refused: ' + err.message);
        return 1;
      }
    }
    case 'proposals': {
      const rows = curator.listProposals(store).map((proposal) => [
        proposal.id,
        proposal.status,
        proposal.artifact,
        proposal.verification ? (proposal.verification.ok ? 'ok' : 'failed') : '-',
        proposal.approved_by || '-',
      ]);
      printRows(rows, ['proposal', 'status', 'artifact', 'verified', 'approved_by']);
      return 0;
    }
    case 'show': {
      const proposal = curator.loadProposal(store, positionals[1]);
      console.log(proposal.id + '  ' + proposal.artifact + '  [' + proposal.status + ']');
      console.log('reason: ' + proposal.reason);
      for (const change of proposal.diff) {
        console.log('');
        console.log('  ' + change.field);
        console.log('    before: ' + JSON.stringify(change.before));
        console.log('    after : ' + JSON.stringify(change.after));
      }
      return 0;
    }
    case 'verify': {
      const proposal = curator.loadProposal(store, positionals[1]);
      const result = curator.verifyProposal(store, proposal);
      for (const step of result.plan) {
        console.log((step.hasCases ? 'cases ' : 'no-cases ') + step.id);
      }
      for (const evaluation of result.evals) {
        console.log('  ' + (evaluation.ok === null ? 'SKIP' : evaluation.ok ? 'PASS' : 'FAIL') + ' ' + evaluation.artifact);
      }
      for (const message of result.introduced_errors) console.log('  introduced error: ' + message);
      console.log(result.ok ? 'verification passed' : 'verification FAILED');
      return result.ok ? 0 : 1;
    }
    case 'commit': {
      const proposal = curator.loadProposal(store, positionals[1]);
      try {
        const result = curator.commitProposal(store, proposal, { approveBy: values['approve-by'] });
        console.log('committed ' + proposal.id + ' to ' + result.artifact);
        for (const change of result.diff) console.log('  changed ' + change.field);
        return 0;
      } catch (err) {
        console.error('refused: ' + err.message);
        return 1;
      }
    }
    case 'reject': {
      const proposal = curator.loadProposal(store, positionals[1]);
      curator.rejectProposal(store, proposal, values.note);
      console.log('rejected ' + proposal.id);
      return 0;
    }
    case 'curate': {
      const action = Boolean(values['open-gaps'] || values.propose);
      const result = curate.plan(store, { today: values.today, force: values.force, action });
      if (values.json) {
        console.log(
          JSON.stringify(
            {
              fingerprint: result.fingerprint,
              unchanged: result.unchanged,
              gated: result.gated,
              items: result.items,
              suppressed: result.suppressed,
            },
            null,
            2,
          ),
        );
      } else {
        printRows(
          result.items.map((item) => [item.artifact, item.code, item.needs, item.autonomy, item.owner]),
          ['artifact', 'finding', 'needs', 'autonomy', 'owner'],
        );
        if (result.suppressed.length > 0) {
          console.log('');
          for (const entry of result.suppressed) console.log('suppressed ' + entry.key + ': ' + entry.reason);
        }
        console.log('');
        console.log(
          result.items.length + ' item(s), ' + result.suppressed.length + ' suppressed, fingerprint ' + result.fingerprint,
        );
      }

      if (result.gated) {
        console.log('no new signals since ' + result.previous + '; nothing opened (use --force to redo)');
        return 0;
      }

      let opened = 0;
      if (values['open-gaps']) {
        const ids = curate.openGaps(store, result.items);
        opened = ids.length;
        if (ids.length > 0) console.log('opened gaps: ' + ids.join(', '));
      }
      if (values.propose) {
        const outcome = curate.proposeMechanical(store, result.items, { today: values.today });
        for (const id of outcome.created) console.log('proposed ' + id);
        for (const refusal of outcome.refused) console.log('refused ' + refusal.artifact + ': ' + refusal.reason);
      }
      curate.recordPlan(store, result, opened);
      return 0;
    }
    case 'draft': {
      const target = positionals[1];
      if (!target) {
        console.error('draft needs an artifact id or an item key from `kf curate`');
        return 2;
      }
      const planned = curate.plan(store, { today: values.today, action: true, includeTracked: true });
      const item = planned.items.find((entry) => entry.key === target || entry.artifact === target);
      if (!item) {
        console.error('no open curator item for ' + target + '; run `kf curate` first');
        return 2;
      }
      const request = draft.buildRequest(store, item, { today: values.today });
      if (values.json || (!values.exec && !values.reply)) {
        console.log(JSON.stringify(request, null, 2));
      }
      if (!values.exec && !values.reply) return 0;

      let raw;
      if (values.reply) {
        raw = fs.readFileSync(values.reply, 'utf8');
      } else {
        const run = spawnSync(values.exec, {
          shell: true,
          input: JSON.stringify(request),
          encoding: 'utf8',
          timeout: 300000,
        });
        if (run.error) {
          console.error('drafter failed: ' + run.error.message);
          return 1;
        }
        if (run.status !== 0) {
          console.error('drafter exited ' + run.status + ': ' + String(run.stderr || '').slice(0, 400));
          return 1;
        }
        raw = run.stdout || '';
      }

      const parsed = draft.parseReply(raw);
      if (!parsed.ok) {
        console.error(parsed.error);
        return 1;
      }
      const artifact = store.artifacts.get(String(item.artifact).split(',')[0]);
      const verdict = draft.validateReply(parsed.value, artifact);
      for (const error of verdict.errors) console.error('rejected: ' + error);
      if (!verdict.ok) return 1;
      if (!values.json) {
        console.log('reply accepted: ' + Object.keys(verdict.patch).join(', '));
        console.log('rationale: ' + verdict.rationale);
      }
      if (values.apply) {
        const proposal = draft.toProposal(store, item, parsed.value);
        console.log('created ' + proposal.id + ' (pending verification)');
      }
      return 0;
    }
    case 'supersede': {
      const oldId = positionals[1];
      if (!oldId || !values.with) {
        console.error('supersede needs <old-fact> and --with <new-fact>');
        return 2;
      }
      try {
        history.setSupersession(store, oldId, values.with, { actor: values.by || 'curator' });
        console.log('superseded ' + oldId + ' with ' + values.with + ' (both entries keep their history)');
        return 0;
      } catch (err) {
        console.error('refused: ' + err.message);
        return 1;
      }
    }
    case 'tombstone': {
      const id = positionals[1];
      if (!id || !values.reason) {
        console.error('tombstone needs <fact> and --reason wrong|retention|superseded');
        return 2;
      }
      try {
        history.tombstone(store, id, { reason: values.reason, note: values.note, actor: values.by || 'human' });
        console.log('tombstoned ' + id + ' (' + values.reason + '); the record stays readable');
        return 0;
      } catch (err) {
        console.error('refused: ' + err.message);
        return 1;
      }
    }
    case 'as-of': {
      const key = positionals[1];
      if (!key || !values.at) {
        console.error('as-of needs <fact-key> and --at YYYY-MM-DD');
        return 2;
      }
      const live = history.asOf(store, key, values.at);
      if (live.length === 0) {
        console.log('no live entry for ' + key + ' on ' + values.at);
        return 0;
      }
      printRows(
        live.map((fact) => [fact.id, fact.data.valid_from, fact.data.recorded_at, fact.data.statement]),
        ['id', 'valid_from', 'recorded_at', 'statement'],
      );
      return 0;
    }
    case 'history': {
      const key = positionals[1];
      if (!key) {
        console.error('history needs <fact-key>');
        return 2;
      }
      const record = history.history(store, key);
      if (record.entries.length === 0) {
        console.log('no entries for ' + key);
        return 0;
      }
      printRows(
        record.entries.map((entry) => [
          entry.id,
          entry.recorded_at,
          entry.tombstoned ? 'dead: ' + entry.tombstone_reason : 'live',
          entry.superseded_by || '-',
        ]),
        ['id', 'recorded_at', 'state', 'superseded_by'],
      );
      for (const event of record.events) {
        console.log('  ' + event.ts + '  ' + event.type + '  ' + (event.artifact || ''));
      }
      return 0;
    }
    case 'forget': {
      const ref = positionals[1];
      if (!ref) {
        console.error('forget needs a source ref, for example doc:finance-policy-v4');
        return 2;
      }
      const plan = retention.sweep(store, ref);
      if (plan.clean) {
        console.log('nothing derives from ' + ref);
        return 0;
      }
      printRows(
        plan.entries.map((entry) => [entry.id, entry.kind, entry.relation, entry.action, entry.why]),
        ['artifact', 'kind', 'relation', 'action', 'why'],
      );
      if (!values.apply) {
        console.log('');
        console.log(
          'dry run: ' +
            plan.tombstone.length +
            ' direct fact(s) would be tombstoned, ' +
            plan.human.length +
            ' artifact(s) need a person (pass --apply to do the mechanical half)',
        );
        return 0;
      }
      const outcome = retention.applySweep(store, ref, {
        reason: values.reason || 'retention',
        note: values.note,
        actor: values.by || 'human',
      });
      console.log('');
      console.log('tombstoned: ' + (outcome.tombstoned.length === 0 ? 'none' : outcome.tombstoned.join(', ')));
      for (const entry of outcome.remaining) {
        console.log('still needs a person: ' + entry.id + ' (' + entry.kind + '): ' + entry.why);
      }
      return 0;
    }
    case 'route':
      console.log(buildPromptBlock());
      return 0;
    case 'stats':
      return cmdStats(store);
    default:
      console.log(USAGE);
      return 0;
  }
}

module.exports = { DEFAULT_ROOT, USAGE, main };
