'use strict';

/**
 * Find the range references in a formula.
 *
 * Sheets' range syntax is small but its arguments are not: a formula copied from
 * a French-locale workbook separates arguments with `;` where another uses `,`,
 * and a range may be sheet-qualified (`Inputs!$B$2:$B$31`), quoted because the
 * tab holds a space (`'Agent Analysis'!A1:B2`), or unqualified and therefore
 * local to its own tab.
 *
 * Only ranges that state both ends are returned: an open range (`$B$2:$B`,
 * `B:B`) cannot fall short of the data it reads, so it is not interesting. A
 * single cell is not a range either, and function names must never be read as
 * one, which is why the sheet qualifier or a colon is required.
 */

// A sheet qualifier is `Name!` or `'Quoted Name'!`; the reference is one or two
// endpoints, each with an optional column and an optional row.
// The qualifier allows a leading digit because fiscal tabs are named `2Q26`.
// It always ends in `!`, so this cannot swallow a plain number.
const SHEET_REF = /(?:('(?:[^']|'')*'|[\w.]+)!)?\$?([A-Za-z]{0,3})\$?(\d{1,7}):\$?([A-Za-z]{0,3})\$?(\d{1,7})/g;

/**
 * The ranges a formula reads, with both ends resolved.
 *
 * @param {string} formula e.g. `=FILTER(Sub_Rates!$L$2:$L$52;A2=A1)`
 * @returns {{ sheet: string|null, startRow: number, endRow: number, columns: string|null, text: string }[]}
 *   `sheet` is null for a reference local to the formula's own tab; `columns` is
 *   the A1 column part when the range is column-bounded, null for `2:52`.
 */
function parseRangeRefs(formula) {
  const refs = [];
  const source = String(formula ?? '');
  for (const match of source.matchAll(SHEET_REF)) {
    const [, rawSheet, startColumn, startRow, endColumn, endRow] = match;
    // A bare `AA1` would otherwise match as a column-only endpoint; require a
    // row on both sides so the range is genuinely row-bounded.
    if (startColumn !== '' && startRow === '') continue;
    if (endColumn !== '' && endRow === '') continue;
    const sheet = rawSheet === undefined ? null : rawSheet.startsWith("'")
      ? rawSheet.slice(1, -1).replace(/''/g, "'")
      : rawSheet;
    const columns = startColumn === '' ? null : `${startColumn.toUpperCase()}:${(endColumn || startColumn).toUpperCase()}`;
    refs.push({
      sheet,
      startRow: Number(startRow),
      endRow: Number(endRow),
      columns,
      text: match[0],
    });
  }
  return refs;
}

module.exports = { parseRangeRefs };
