#!/usr/bin/env node
'use strict';

/**
 * gsheet — read and write Google Sheets ranges from a shell.
 *
 *   gsheet get       <id|url> <range> [--json] [--formula]
 *   gsheet batch-get <id|url> <range> [range...] [--json] [--formula]
 *   gsheet put       <id|url> <range> [--file PATH | --stdin] [--expect-file PATH] [--user] [--dry-run] [--verify]
 *   gsheet append    <id|url> <range> [--file PATH | --stdin] [--user] [--dry-run] [--verify]
 *   gsheet clear     <id|url> <range> [--dry-run]
 *   gsheet copy      <id|url> <source-range> <dest-range> [--paste TYPE] [--dry-run] [--verify]
 *   gsheet audit     <id|url> [--all] [--json]
 *   gsheet tabs      <id|url>
 *   gsheet login     [--client-id ID --client-secret SECRET] [--no-open]
 *   gsheet whoami
 *
 * A range is A1 notation, `Sheet1!A1:C3` or just `A1:C3` for the first tab.
 * `get` prints TSV so it pipes into anything; `--json` prints the API's arrays.
 * `--user` sets USER_ENTERED, which is what makes a leading `=` a formula
 * rather than text. When AGENTQ_BENCHMARK_SHEET_ID is set, `<id|url>` may be
 * omitted (or passed as `-`). Credentials come from the environment or
 * `<home>/data/gsheets-oauth.json`; nothing is written outside the agentq home
 * unless `--token-file` / `--oauth-file` name another path.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { homeDataDir } = require('@juanbenjumea/roi-tracker/lib/home.js');
const { parseTsv, formatTsv } = require('../src/lib/gsheets/tsv.js');
const { verifyWrite, verifyExpected } = require('../src/lib/gsheets/verify.js');
const { auditSpreadsheet } = require('../src/lib/gsheets/audit.js');
const { getAccessToken, describeCredential, loginInstalledApp } = require('../src/lib/gsheets/auth.js');
const {
  PASTE_TYPES,
  parseA1Range,
  getValues,
  batchGetValues,
  putValues,
  appendValues,
  clearValues,
  copyPaste,
  getSpreadsheet,
  sheetTabs,
} = require('../src/lib/gsheets/api.js');

const USAGE = `Usage:
  gsheet get       [id|url] <range> [--json] [--formula]
  gsheet batch-get <id|url|-> <range> [range...] [--json] [--formula]
  gsheet put       [id|url] <range> [--file PATH | --stdin] [--expect-file PATH] [--user] [--dry-run] [--verify]
  gsheet append    [id|url] <range> [--file PATH | --stdin] [--user] [--dry-run] [--verify]
  gsheet clear     [id|url] <range> [--dry-run]
  gsheet copy      [id|url] <source-range> <dest-range> [--paste normal|formula|values|format] [--dry-run] [--verify]
  gsheet audit     [id|url] [--all] [--json]
  gsheet tabs      [id|url]
  gsheet login     [--client-id ID --client-secret SECRET] [--no-open]
  gsheet whoami

Options:
  --json             print the API's value arrays as JSON instead of TSV
  --formula          read formulas rather than computed values (get / batch-get)
  --user             write with USER_ENTERED: "=..." becomes a formula, dates parse
  --raw              write with RAW (the default) and store text verbatim
  --paste TYPE       paste mode for copy: normal (default), formula, values, format
  --dry-run          validate and print what a write/clear/copy would send without mutating
  --verify           read the written range back and fail if a cell disagrees
  --all              audit also the ranges local to their own tab
  --expect-file PATH fail before writing if the target does not hold this TSV
  --file PATH        read the TSV payload from PATH instead of stdin
  --stdin            read the TSV payload from stdin (the default when no --file)
  --no-cache         ignore the cached access token
  --no-open          print the OAuth consent URL without launching a browser (login)
  --token-file PATH  use this token cache instead of <home>/data/gsheets-token.json
  --oauth-file PATH  use this OAuth store instead of <home>/data/gsheets-oauth.json
  --client-id ID     OAuth client ID for login (default: GOOGLE_CLIENT_ID)
  --client-secret S  OAuth client secret for login (default: GOOGLE_CLIENT_SECRET)

Exit codes:
  0 success   1 refused or failed, nothing written   2 usage
  3 the write landed but a cell did not read back as written

Defaults:
  AGENTQ_BENCHMARK_SHEET_ID supplies [id|url] when omitted or passed as "-".

Credentials, in precedence order:
  GOOGLE_ACCESS_TOKEN, GOOGLE_SERVICE_ACCOUNT_JSON (inline JSON or a path),
  GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN,
  or <home>/data/gsheets-oauth.json (created by \`gsheet login\`).`;

/** A usage problem: reported without a stack, exit code 2. */
class UsageError extends Error {}

/**
 * A write that landed but did not read back: exit code 3.
 *
 * Distinct from 1, which means nothing was written (a refused guard, a rejected
 * payload, a credential problem). Conflating them lets a wrapper that retries on
 * 1 write twice.
 */
class VerificationError extends Error {}

/**
 * Accept a full spreadsheet URL or a bare id.
 *
 * @param {string} value
 * @returns {string}
 */
function spreadsheetIdFrom(value) {
  const match = String(value).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : String(value);
}

/**
 * Split argv into a command, positionals and options.
 *
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const flags = new Set();
  const options = {};
  const positional = [];
  const withValue = {
    '--file': 'file',
    '--expect-file': 'expectFile',
    '--token-file': 'tokenFile',
    '--oauth-file': 'oauthFile',
    '--paste': 'paste',
    '--client-id': 'clientId',
    '--client-secret': 'clientSecret',
  };
  const booleanFlags = new Set([
    '--json',
    '--formula',
    '--user',
    '--raw',
    '--stdin',
    '--no-cache',
    '--no-open',
    '--dry-run',
    '--verify',
    '--all',
    '--help',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg in withValue) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      options[withValue[arg]] = value;
      i += 1;
      continue;
    }
    if (booleanFlags.has(arg)) {
      flags.add(arg.slice(2));
      continue;
    }
    if (arg === '-h') {
      flags.add('help');
      continue;
    }
    if (arg.startsWith('--')) throw new UsageError(`unknown option ${arg}`);
    positional.push(arg);
  }
  return { command: positional[0], args: positional.slice(1), flags, options };
}

/**
 * Read the TSV payload for a write.
 *
 * @param {{ flags: Set<string>, options: Record<string, string> }} parsed
 * @param {{ stdin?: string }} [context]
 * @returns {string}
 */
function readPayload({ flags, options }, context = {}) {
  if (options.file) return fs.readFileSync(options.file, 'utf8');
  if (typeof context.stdin === 'string') return context.stdin;
  if (flags.has('stdin') || !process.stdin.isTTY) return fs.readFileSync(0, 'utf8');
  throw new UsageError('no payload: pass --file PATH or pipe TSV on stdin');
}

/**
 * Resolve `<id|url>` and the remaining positional arguments, allowing
 * AGENTQ_BENCHMARK_SHEET_ID to fill in the spreadsheet id when omitted (for
 * fixed-arity commands) or when passed as `-`.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {Record<string, string|undefined>} env
 * @returns {{ spreadsheetId: string, rest: string[] }}
 */
function resolveSheetAndRest(command, args, env) {
  const defaultSheet = typeof env?.AGENTQ_BENCHMARK_SHEET_ID === 'string' ? env.AGENTQ_BENCHMARK_SHEET_ID.trim() : '';
  const omittedArity = { tabs: 0, get: 1, put: 1, append: 1, clear: 1, copy: 2, audit: 0 };

  if (args[0] === '-') {
    if (!defaultSheet) throw new UsageError('placeholder "-" requires AGENTQ_BENCHMARK_SHEET_ID');
    return { spreadsheetId: spreadsheetIdFrom(defaultSheet), rest: args.slice(1) };
  }
  if (defaultSheet && command in omittedArity && args.length === omittedArity[command]) {
    return { spreadsheetId: spreadsheetIdFrom(defaultSheet), rest: args };
  }
  if (!args[0]) throw new UsageError(`${command} needs a spreadsheet id or URL`);
  return { spreadsheetId: spreadsheetIdFrom(args[0]), rest: args.slice(1) };
}

/**
 * Best-effort browser open for `gsheet login`. Never throws if the environment
 * is headless or over SSH.
 *
 * @param {string} url
 */
function openBrowserUrl(url) {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* URL is already printed to stderr */
  }
}

/**
 * Check a payload's shape against the range it is written to.
 *
 * Three failures are worth catching before the request leaves the process, all
 * of them silent in the API: a ragged payload shifts every later field into
 * the wrong column, a payload wider or longer than its range comes back as an
 * opaque 400, and a payload smaller than its range leaves the tail of the range
 * holding whatever was there before.
 *
 * Returns a warning line when the write is legal but partial, and throws
 * `UsageError` when it is not legal at all. `append` may be taller than its
 * range (it grows the table) but still not wider.
 *
 * @param {{ command: string, range: string, rows: string[][] }} opts
 * @returns {string|null}
 */
function checkPayloadShape({ command, range, rows }) {
  const widths = rows.map((row) => row.length);
  const raggedAt = widths.findIndex((width) => width !== widths[0]);
  if (raggedAt !== -1) {
    throw new UsageError(
      `the payload is ragged: row 1 has ${widths[0]} column(s), row ${raggedAt + 1} has ${widths[raggedAt]}`,
    );
  }

  let grid;
  try {
    grid = parseA1Range(range);
  } catch (error) {
    throw new UsageError(error.message);
  }
  const rangeRows =
    grid.startRowIndex === undefined || grid.endRowIndex === undefined ? null : grid.endRowIndex - grid.startRowIndex;
  const rangeColumns =
    grid.startColumnIndex === undefined || grid.endColumnIndex === undefined
      ? null
      : grid.endColumnIndex - grid.startColumnIndex;

  if (rangeColumns !== null && widths[0] > rangeColumns) {
    throw new UsageError(`the payload has ${widths[0]} column(s) but ${range} spans ${rangeColumns}`);
  }
  if (command === 'put' && rangeRows !== null && rows.length > rangeRows) {
    throw new UsageError(`the payload has ${rows.length} row(s) but ${range} spans ${rangeRows}`);
  }

  const short = [];
  if (command === 'put' && rangeRows !== null && rows.length < rangeRows) {
    short.push(`${rows.length} of ${rangeRows} row(s)`);
  }
  if (rangeColumns !== null && widths[0] < rangeColumns) {
    short.push(`${widths[0]} of ${rangeColumns} column(s)`);
  }
  if (short.length === 0) return null;
  return `gsheet: warning: writing ${short.join(' and ')}; ${range} keeps its remaining cells\n`;
}

/**
 * Format mismatches one per line, capped so a large range does not flood stderr.
 *
 * @param {{ mismatches: { cell: string, expected: string, actual: string }[] }} report
 * @returns {string}
 */
function mismatchDetails(report) {
  const shown = report.mismatches
    .slice(0, 10)
    .map((entry) => `  ${entry.cell}: expected ${JSON.stringify(entry.expected)}, found ${JSON.stringify(entry.actual)}`);
  const more = report.mismatches.length > shown.length ? `\n  ... ${report.mismatches.length - shown.length} more` : '';
  return `${shown.join('\n')}${more}`;
}

/**
 * The error a failed read-back becomes: exit 1, one line per offending cell.
 *
 * @param {{ checked: number, mismatches: { cell: string, expected: string, actual: string }[] }} report
 * @param {string} range
 * @returns {Error}
 */
function mismatchError(report, range) {
  return new VerificationError(
    `${report.mismatches.length} of ${report.checked} cell(s) did not read back as written at ${range}:\n${mismatchDetails(report)}`,
  );
}

/**
 * The error a failed compare-and-swap guard becomes: nothing was written.
 *
 * @param {{ checked: number, mismatches: { cell: string, expected: string, actual: string }[] }} report
 * @param {string} range
 * @returns {Error}
 */
function expectationError(report, range) {
  return new Error(
    `${report.mismatches.length} of ${report.checked} cell(s) at ${range} changed since you last read them; refusing to write:\n${mismatchDetails(report)}`,
  );
}

/**
 * Trim a grid to the rows and columns a range can hold.
 *
 * `copy --verify` reads the source and compares it with the destination. Without
 * this, an open-ended or short destination range would report mismatches for
 * cells outside the block that was actually copied.
 *
 * @param {string[][]} rows
 * @param {string} range
 * @returns {string[][]}
 */
function clampToRange(rows, range) {
  const grid = parseA1Range(range);
  const maxRows =
    grid.startRowIndex === undefined || grid.endRowIndex === undefined ? null : grid.endRowIndex - grid.startRowIndex;
  const maxColumns =
    grid.startColumnIndex === undefined || grid.endColumnIndex === undefined
      ? null
      : grid.endColumnIndex - grid.startColumnIndex;
  const kept = maxRows === null ? rows : rows.slice(0, maxRows);
  return maxColumns === null ? kept : kept.map((row) => row.slice(0, maxColumns));
}

/**
 * Run a post-write check whose write has already been applied.
 *
 * Everything that goes wrong here — a disagreeing cell, a 429 on the read-back, a
 * credential that expired between the write and the read — means the same thing:
 * the sheet was changed and we cannot confirm the result. Reporting 1 would let a
 * retry-on-1 wrapper write a second time, which for `append` duplicates rows.
 *
 * @template T
 * @param {() => Promise<T>} check
 * @returns {Promise<T>}
 */
async function afterWrite(check) {
  try {
    return await check();
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError(`${error.message} (the write had already landed)`);
  }
}

/**
 * Run one command, returning what to print on stdout.
 *
 * @param {string[]} argv
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   fetchImpl?: Function,
 *   stdin?: string,
 *   stderr?: { write: (chunk: string) => void },
 *   openBrowser?: boolean,
 *   onLoginUrl?: (url: string, meta: { redirectUri: string, state: string }) => void,
 * }} [context]
 * @returns {Promise<string>}
 */
async function run(argv, context = {}) {
  const parsed = parseArgs(argv);
  const { command, args, flags, options } = parsed;
  const env = context.env ?? process.env;
  const dataDir = homeDataDir({ env });
  const tokenFile = options.tokenFile ?? path.join(dataDir, 'gsheets-token.json');
  const oauthFile = options.oauthFile ?? path.join(dataDir, 'gsheets-oauth.json');

  if (flags.has('help') || command === undefined) return USAGE;
  if (command === 'whoami') {
    const described = describeCredential(env, { oauthFile });
    return described ? `${described}\n` : 'no Google credential configured\n';
  }

  if (command === 'login') {
    if (flags.has('dry-run')) {
      throw new UsageError('--dry-run is not valid with login: it would open the OAuth flow and save a credential');
    }
    const clientId = (options.clientId ?? env.GOOGLE_CLIENT_ID ?? '').trim();
    const clientSecret = (options.clientSecret ?? env.GOOGLE_CLIENT_SECRET ?? '').trim();
    if (!clientId || !clientSecret) {
      throw new UsageError('login needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (or --client-id / --client-secret)');
    }
    const errOut = context.stderr ?? process.stderr;
    const result = await loginInstalledApp({
      clientId,
      clientSecret,
      oauthFile,
      tokenFile,
      fetchImpl: context.fetchImpl,
      onUrl: (url, meta) => {
        errOut.write(`Open this URL to authorize gsheet:\n  ${url}\n`);
        if (context.onLoginUrl) context.onLoginUrl(url, meta);
        if (!flags.has('no-open') && context.openBrowser !== false) openBrowserUrl(url);
      },
    });
    return `saved OAuth credentials for client ${result.clientId} at ${result.oauthFile}\n`;
  }

  // Validate the whole command before asking for a credential: a wrong range or
  // an empty payload is a usage mistake, and reporting it as an auth failure
  // sends the operator looking in the wrong place.
  const known = new Set(['get', 'batch-get', 'put', 'append', 'clear', 'copy', 'audit', 'tabs']);
  if (!known.has(command)) throw new UsageError(`unknown command ${command}`);

  const { spreadsheetId, rest } = resolveSheetAndRest(command, args, env);
  const valueInputOption = flags.has('user') ? 'USER_ENTERED' : 'RAW';
  const dryRun = flags.has('dry-run');

  if (command === 'get' || command === 'put' || command === 'append' || command === 'clear') {
    if (!rest[0]) throw new UsageError(`${command} needs a range, e.g. Sheet1!A1:C3`);
  }
  if (command === 'batch-get' && rest.length === 0) {
    throw new UsageError('batch-get needs at least one range, e.g. Score!A1:H25 Inputs!A1:L31');
  }
  if (command === 'copy') {
    if (!rest[0] || !rest[1]) throw new UsageError('copy needs <source-range> and <dest-range>');
    const pasteKey = options.paste ?? 'normal';
    if (!PASTE_TYPES[pasteKey]) {
      throw new UsageError(`unknown --paste value ${pasteKey} (use normal, formula, values, or format)`);
    }
    try {
      parseA1Range(rest[0]);
      parseA1Range(rest[1]);
    } catch (error) {
      throw new UsageError(error.message);
    }
  }

  if (options.expectFile !== undefined && command !== 'put') {
    throw new UsageError('--expect-file is only valid with put');
  }

  const rows = command === 'put' || command === 'append' ? parseTsv(readPayload(parsed, context)) : null;
  if (rows && rows.length === 0) throw new UsageError('the payload is empty');

  if (rows) {
    const warning = checkPayloadShape({ command, range: rest[0], rows });
    if (warning) (context.stderr ?? process.stderr).write(warning);
  }

  // The guard's expected rows describe the cells the payload overwrites. Sheets
  // trims trailing empty cells from a read, so shorter is fine; longer is a
  // shape mistake that would silently leave expected cells unchecked.
  let expectRows = null;
  if (command === 'put' && options.expectFile !== undefined) {
    expectRows = parseTsv(fs.readFileSync(options.expectFile, 'utf8'));
    if (expectRows.length > rows.length) {
      throw new UsageError(`--expect-file has ${expectRows.length} row(s) but the payload has ${rows.length}`);
    }
    expectRows.forEach((row, rowIndex) => {
      if (row.length > rows[rowIndex].length) {
        throw new UsageError(
          `--expect-file row ${rowIndex + 1} has ${row.length} column(s) but the payload row has ${rows[rowIndex].length}`,
        );
      }
    });
  }

  if (dryRun) {
    if (command === 'put' || command === 'append') {
      const cells = rows.reduce((sum, row) => sum + row.length, 0);
      const guard = expectRows ? ' if expected cells still match' : '';
      return `dry-run: would ${command} ${rows.length} row(s), ${cells} cell(s) at ${rest[0]} (${valueInputOption}) in ${spreadsheetId}${guard}\n`;
    }
    if (command === 'clear') {
      return `dry-run: would clear ${rest[0]} in ${spreadsheetId}\n`;
    }
    if (command === 'copy') {
      const pasteType = PASTE_TYPES[options.paste ?? 'normal'];
      return `dry-run: would copy ${rest[0]} -> ${rest[1]} (${pasteType}) in ${spreadsheetId}\n`;
    }
  }

  const token = await getAccessToken({
    env,
    fetchImpl: context.fetchImpl,
    tokenFile,
    oauthFile,
    cache: !flags.has('no-cache'),
  });

  if (command === 'audit') {
    const report = await auditSpreadsheet({
      token,
      spreadsheetId,
      fetchImpl: context.fetchImpl,
      includeLocal: flags.has('all'),
    });
    if (flags.has('json')) {
      return { output: `${JSON.stringify(report, null, 2)}\n`, exitCode: report.findings.length === 0 ? 0 : 1 };
    }
    if (report.findings.length === 0) {
      return `no brittle lookups across ${report.tabs.length} tab(s)\n`;
    }
    const rows = [['status', 'tab', 'reference', 'reads', 'rows', 'cells']];
    for (const finding of report.findings) {
      rows.push([
        finding.status,
        finding.tab,
        finding.reference,
        finding.referencedTab,
        finding.referencedRows === null ? '?' : finding.referencedRows,
        finding.cells.join(' '),
      ]);
    }
    return { output: `${formatTsv(rows)}\n`, exitCode: 1 };
  }

  if (command === 'tabs') {
    const tabs = sheetTabs(await getSpreadsheet({ token, spreadsheetId, fetchImpl: context.fetchImpl }));
    return `${formatTsv([['index', 'title', 'sheetId'], ...tabs.map((tab) => [tab.index, tab.title, tab.sheetId])])}\n`;
  }

  if (command === 'get') {
    const values = await getValues({
      token,
      spreadsheetId,
      range: rest[0],
      valueRenderOption: flags.has('formula') ? 'FORMULA' : undefined,
      fetchImpl: context.fetchImpl,
    });
    return flags.has('json') ? `${JSON.stringify(values, null, 2)}\n` : `${formatTsv(values)}\n`;
  }

  if (command === 'batch-get') {
    const ranges = await batchGetValues({
      token,
      spreadsheetId,
      ranges: rest,
      valueRenderOption: flags.has('formula') ? 'FORMULA' : undefined,
      fetchImpl: context.fetchImpl,
    });
    if (flags.has('json')) return `${JSON.stringify(ranges, null, 2)}\n`;
    return `${ranges.map((entry) => `# ${entry.range}\n${formatTsv(entry.values)}`).join('\n\n')}\n`;
  }

  if (command === 'clear') {
    const result = await clearValues({ token, spreadsheetId, range: rest[0], fetchImpl: context.fetchImpl });
    return `cleared ${result?.clearedRange ?? rest[0]}\n`;
  }

  if (command === 'copy') {
    const pasteType = PASTE_TYPES[options.paste ?? 'normal'];
    // The intended result of a copy is "the destination now holds the source",
    // so read the source first: comparing the two is the only way to know the
    // paste landed, and which side differs when it did not.
    let desired = null;
    if (flags.has('verify')) {
      const source = await getValues({
        token,
        spreadsheetId,
        range: rest[0],
        valueRenderOption: 'UNFORMATTED_VALUE',
        fetchImpl: context.fetchImpl,
      });
      if (source.length === 0) throw new Error(`nothing to copy: ${rest[0]} is empty`);
      desired = clampToRange(source, rest[1]);
    }
    await copyPaste({
      token,
      spreadsheetId,
      sourceRange: rest[0],
      destRange: rest[1],
      pasteType,
      fetchImpl: context.fetchImpl,
    });
    if (!desired) return `copied ${rest[0]} -> ${rest[1]} (${pasteType})\n`;
    const report = await afterWrite(() =>
      verifyWrite({
        token,
        spreadsheetId,
        range: rest[1],
        rows: desired,
        fetchImpl: context.fetchImpl,
      }),
    );
    if (report.mismatches.length > 0) throw mismatchError(report, rest[1]);
    return `copied ${rest[0]} -> ${rest[1]} (${pasteType}); read back ${report.checked} cell(s), all match\n`;
  }

  if (command === 'put' && expectRows) {
    // Compare-and-swap: read the target first and refuse if it no longer holds
    // what the caller last saw, so a concurrent edit is never silently lost.
    const report = await verifyExpected({
      token,
      spreadsheetId,
      range: rest[0],
      rows,
      expected: expectRows,
      fetchImpl: context.fetchImpl,
    });
    if (report.mismatches.length > 0) throw expectationError(report, rest[0]);
  }

  const call = command === 'put' ? putValues : appendValues;
  const result = await call({
    token,
    spreadsheetId,
    range: rest[0],
    values: rows,
    valueInputOption,
    fetchImpl: context.fetchImpl,
  });
  const updated = result?.updates?.updatedRange ?? rest[0];
  const cells = result?.updates?.updatedCells ?? rows.reduce((sum, row) => sum + row.length, 0);

  // A 200 means the API accepted the request, not that the cells hold what was
  // sent. `--verify` reads the written range back and refuses to report success
  // when a cell disagrees, which is the only way to catch a write that parsed
  // differently than intended.
  if (flags.has('verify')) {
    // `append` grows the table, so only the API knows where the rows landed. The
    // marker range would verify the wrong cells, so an absent report is refused
    // rather than guessed at.
    if (command === 'append' && result?.updates?.updatedRange === undefined) {
      // The append has already landed, so this is exit 3, not 1: a wrapper that
      // retries on 1 would append the same rows twice.
      throw new VerificationError(
        `the API did not report where the append landed, so ${rest[0]} cannot be verified; check it with \`gsheet get\``,
      );
    }
    const written = command === 'put' ? rest[0] : updated;
    const report = await afterWrite(() =>
      verifyWrite({
        token,
        spreadsheetId,
        range: written,
        rows,
        fetchImpl: context.fetchImpl,
      }),
    );
    if (report.mismatches.length > 0) throw mismatchError(report, written);
    return `${command === 'put' ? 'wrote' : 'appended'} ${rows.length} row(s), ${cells} cell(s) at ${updated}; read back ${report.checked} cell(s), all match\n`;
  }

  return `${command === 'put' ? 'wrote' : 'appended'} ${rows.length} row(s), ${cells} cell(s) at ${updated}\n`;
}

if (require.main === module) {
  run(process.argv.slice(2)).then(
    (result) => {
      // A report (audit) has an exit code of its own: findings are printed in
      // full and the status says whether they were found, without a stack.
      if (typeof result === 'string') {
        process.stdout.write(result);
        return;
      }
      process.stdout.write(result.output ?? '');
      process.exitCode = result.exitCode ?? 0;
    },
    (error) => {
      process.stderr.write(`gsheet: ${error.message}\n`);
      process.exit(error instanceof UsageError ? 2 : error instanceof VerificationError ? 3 : 1);
    },
  );
}

module.exports = { run, parseArgs, spreadsheetIdFrom, resolveSheetAndRest, UsageError, VerificationError };
