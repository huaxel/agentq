'use strict';

/**
 * Tab-separated values, the format Google Sheets uses on the clipboard.
 *
 * The Sheets API speaks 2-D arrays; TSV exists so an agent can move a range in
 * and out of a shell without a JSON serializer, and so a paste into the browser
 * and an API write carry the same payload.
 *
 * Quoting follows the CSV convention Sheets itself emits: a field containing a
 * tab, a newline or a double quote is wrapped in double quotes, and an embedded
 * double quote is doubled. A parser that ignored quoting would split any cell
 * holding multi-line text into phantom rows.
 */

/**
 * Parse TSV into rows of fields.
 *
 * @param {string} text
 * @returns {string[][]} rows of cells; trailing empty rows are dropped.
 */
function parseTsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;

  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"' && field === '') {
      quoted = true;
      i += 1;
      continue;
    }
    if (char === '\t') {
      endField();
      i += 1;
      continue;
    }
    if (char === '\r') {
      i += 1;
      continue;
    }
    if (char === '\n') {
      endRow();
      i += 1;
      continue;
    }
    field += char;
    i += 1;
  }

  if (field !== '' || row.length > 0) endRow();
  while (rows.length > 0 && rows[rows.length - 1].every((cell) => cell === '')) rows.pop();
  return rows;
}

/**
 * Render rows as TSV, quoting fields that would otherwise break the parse.
 *
 * @param {unknown[][]} rows
 * @returns {string}
 */
function formatTsv(rows) {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const text = cell === null || cell === undefined ? '' : String(cell);
          return /[\t\n\r"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
        })
        .join('\t'),
    )
    .join('\n');
}

module.exports = { parseTsv, formatTsv };
