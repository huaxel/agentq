'use strict';

/**
 * Read a just-written range back and compare it with what was sent.
 *
 * A `put` that returns 200 says the request was accepted, not that the cells now
 * hold what you sent: `USER_ENTERED` re-parses every cell, a partial payload
 * leaves the rest of the range untouched, and a range written to the wrong tab
 * succeeds just as happily. Reading the range back turns that into an answer.
 *
 * What is compared is the *value*, not the formatting. A cell passes when it
 * reads back as the formula that was sent, as the same text, or as the same
 * number under either decimal convention (`0.7084` and `0,7084` are one value,
 * as are `1,234` and `1234`). Everything else is reported as a mismatch, so a
 * false alarm is possible for a value that only matches under a formatting
 * convention this does not model — it never reports a wrong cell as correct.
 */

const { getValues, cellAddress } = require('./api.js');

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** Collapse whitespace so a formula's spacing is not treated as a difference. */
function normalize(value) {
  return text(value).replace(/\s+/g, ' ').trim();
}

function expandCandidates(raw) {
  // A single separator followed by exactly three digits is ambiguous: `1,234` is
  // 1234 in one convention and 1.234 in another, so both readings are offered
  // and equality with either is enough. Any other shape has one meaning
  // (`98,8` is 98.8, `1,234.56` is 1234.56), so guessing a second one would only
  // manufacture false matches.
  const parts = raw.split(/[.,]/);
  if (parts.length < 2) return [Number(raw)];
  const fraction = parts[parts.length - 1];
  const integerDigits = parts.slice(0, -1).join('');
  const decimal = Number(`${integerDigits}.${fraction}`);
  const ambiguousGrouping = parts.length === 2 && fraction.length === 3 && integerDigits.length <= 3;
  return ambiguousGrouping ? [decimal, Number(parts.join(''))] : [decimal];
}

/**
 * Every number a cell text could reasonably mean, so comparison is not defeated
 * by a locale's decimal mark, a currency symbol, thousands grouping or `%`.
 *
 * @param {unknown} value
 * @returns {number[]} usually one, empty when the text is not a plain number
 */
function numericCandidates(value) {
  let raw = text(value).trim();
  if (raw === '') return [];
  // Accounting negatives are written `(1.5)`; a leading `-` is handled below.
  const negative = /^\(.*\)$/.test(raw);
  if (negative) raw = raw.slice(1, -1);
  let percent = false;
  if (raw.endsWith('%')) {
    percent = true;
    raw = raw.slice(0, -1);
  }
  raw = raw.replace(/[$€£¥]/g, '').replace(/\s/g, '');
  // Drop a sign and keep it, so `-1,5` and `(1,5)` both come out negative.
  const sign = (negative ? -1 : 1) * (raw.startsWith('-') ? -1 : 1);
  raw = raw.replace(/^[+-]/, '');
  if (!/^[0-9.,]+$/.test(raw)) return [];
  const candidates = expandCandidates(raw)
    .map((number) => number * sign)
    .map((number) => (percent ? number / 100 : number))
    .filter((number) => Number.isFinite(number));
  // `1,234` yields two readings, `0,7084` one; dedupe so a value cannot appear
  // to agree with itself twice.
  return [...new Set(candidates)];
}

/**
 * Whether one cell reads back as the value that was written.
 *
 * @param {string} expected the cell text sent
 * @param {string} formula the FORMULA rendering of the cell
 * @param {string} value the UNFORMATTED_VALUE rendering of the cell
 * @returns {boolean}
 */
function cellMatches(expected, formula, value) {
  if (normalize(expected) === '') return normalize(formula) === '' && normalize(value) === '';
  if (normalize(formula) === normalize(expected)) return true;
  if (normalize(value) === normalize(expected)) return true;
  const written = numericCandidates(expected);
  if (written.length === 0) return false;
  const read = numericCandidates(value);
  for (const a of written) {
    for (const b of read) {
      if (Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))) return true;
    }
  }
  return false;
}

/**
 * Read a range and compare it with the rows that were expected.
 *
 * Both a read-back check (`verifyWrite`) and a compare-and-swap guard
 * (`verifyExpected`) ask the same question — does the sheet hold these rows? —
 * so they share the comparison, including the formula/value fallback and the
 * locale-tolerant number match.
 *
 * @param {{ token: string, spreadsheetId: string, range: string, rows: unknown[][], fetchImpl?: Function }} opts
 * @returns {Promise<{ checked: number, mismatches: { cell: string, expected: string, actual: string }[] }>}
 */
async function compareRange({ token, spreadsheetId, range, rows, fetchImpl }) {
  const [formulas, values] = await Promise.all([
    getValues({ token, spreadsheetId, range, valueRenderOption: 'FORMULA', fetchImpl }),
    getValues({ token, spreadsheetId, range, valueRenderOption: 'UNFORMATTED_VALUE', fetchImpl }),
  ]);

  const mismatches = [];
  let checked = 0;
  rows.forEach((row, rowIndex) => {
    row.forEach((expected, columnIndex) => {
      checked += 1;
      const formula = formulas[rowIndex]?.[columnIndex] ?? '';
      const value = values[rowIndex]?.[columnIndex] ?? '';
      if (!cellMatches(text(expected), formula, value)) {
        mismatches.push({
          cell: cellAddress(range, rowIndex, columnIndex),
          expected: text(expected),
          actual: text(value) !== '' ? text(value) : text(formula),
        });
      }
    });
  });
  return { checked, mismatches };
}

/**
 * Compare a written range with the rows that were sent.
 *
 * @param {{ token: string, spreadsheetId: string, range: string, rows: unknown[][], fetchImpl?: Function }} opts
 * @returns {Promise<{ checked: number, mismatches: { cell: string, expected: string, actual: string }[] }>}
 */
async function verifyWrite(opts) {
  return compareRange(opts);
}

/**
 * Compare a range with the content a caller last read before overwriting it.
 *
 * `rows` is the shape of the pending write, so every cell being overwritten is
 * guarded. `expected` is what the caller last read; Sheets trims trailing empty
 * cells from a read, so a missing cell means the caller expected it to be empty
 * and it is still compared that way — not skipped.
 *
 * @param {{ token: string, spreadsheetId: string, range: string, rows: unknown[][], expected: unknown[][], fetchImpl?: Function }} opts
 * @returns {Promise<{ checked: number, mismatches: { cell: string, expected: string, actual: string }[] }>}
 */
async function verifyExpected({ token, spreadsheetId, range, rows, expected, fetchImpl }) {
  const padded = rows.map((row, rowIndex) => row.map((_, columnIndex) => expected?.[rowIndex]?.[columnIndex] ?? ''));
  return compareRange({ token, spreadsheetId, range, rows: padded, fetchImpl });
}

module.exports = { verifyWrite, verifyExpected, cellMatches, numericCandidates, normalize };
