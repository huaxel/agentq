'use strict';

/**
 * Find lookup ranges that stop at a tab's last data row.
 *
 * This is the bug that silently loses models: `Sub_Rates!$L$2:$L$51` read one
 * row short of the table, `FILTER` returned nothing, the dependent cell became
 * `#N/A`, and the model vanished from the aggregate with no error anywhere. The
 * same shape appears whenever a range's last row was correct on the day it was
 * written and the source tab grew afterwards.
 *
 * Two verdicts, because the two cases need different urgency:
 *
 *   drops-rows   the range already stops before the data ends — wrong today
 *   no-headroom  the range ends exactly at the last data row — right today, and
 *                silently wrong the moment a row is appended
 *
 * A range that reaches past the data has headroom and is reported by nothing.
 */

const { batchGetValues, columnLabel, getSpreadsheet, parseA1Range, sheetTabs } = require('./api.js');
const { parseRangeRefs } = require('./formulas.js');

/** The last 1-based row that holds any value. */
function lastDataRow(values) {
  for (let index = values.length - 1; index >= 0; index--) {
    if ((values[index] ?? []).some((cell) => String(cell ?? '').trim() !== '')) return index + 1;
  }
  return 0;
}

/**
 * A whole-tab A1 range. Quotes the title because Sheets requires it for names
 * with spaces or punctuation (`'Agent Analysis'`), and a raw title there is a
 * 400 before the audit ever starts.
 *
 * @param {string} title
 * @returns {string}
 */
function tabRange(title) {
  return `'${String(title).replace(/'/g, "''")}'`;
}

/**
 * How a range's last row compares with the data it reads.
 *
 * @param {number} endRow the range's last row
 * @param {number} dataRows the referenced tab's last data row
 * @returns {'drops-rows'|'no-headroom'|null} null when the range has headroom
 */
function classifyReference(endRow, dataRows) {
  if (endRow < dataRows) return 'drops-rows';
  if (endRow === dataRows) return 'no-headroom';
  return null;
}

/**
 * Audit every row-bounded range in a spreadsheet against the tab it reads.
 *
 * References local to a formula's own tab are skipped unless `includeLocal` is
 * set: the reported bug class is a lookup into another tab, and ordinary
 * arithmetic over one tab is mostly noise.
 *
 * @param {{ token: string, spreadsheetId: string, fetchImpl?: Function, includeLocal?: boolean }} opts
 * @returns {Promise<{ tabs: string[], scanned: number, findings: object[] }>}
 */
async function auditSpreadsheet({ token, spreadsheetId, fetchImpl, includeLocal = false }) {
  const tabs = sheetTabs(await getSpreadsheet({ token, spreadsheetId, fetchImpl }));
  const titles = tabs.map((tab) => tab.title);
  const tabRanges = titles.map(tabRange);

  const [formulas, values] = await Promise.all([
    batchGetValues({ token, spreadsheetId, ranges: tabRanges, valueRenderOption: 'FORMULA', fetchImpl }),
    batchGetValues({ token, spreadsheetId, ranges: tabRanges, valueRenderOption: 'UNFORMATTED_VALUE', fetchImpl }),
  ]);

  // The API returns valueRanges in request order; fall back to that when a range
  // label cannot be parsed rather than pairing a tab with another tab's data.
  const tabOf = (entry, index) => {
    try {
      return parseA1Range(entry.range).sheetName ?? titles[index];
    } catch {
      return titles[index];
    }
  };

  const dataRows = new Map();
  values.forEach((entry, index) => {
    dataRows.set(tabOf(entry, index), lastDataRow(entry.values));
  });

  const groups = new Map();
  let scanned = 0;
  formulas.forEach((entry, index) => {
    const tab = tabOf(entry, index);
    entry.values.forEach((row, rowIndex) => {
      row.forEach((formula, columnIndex) => {
        const text = String(formula ?? '');
        if (!text.includes(':')) return;
        scanned += 1;
        for (const ref of parseRangeRefs(text)) {
          if (ref.sheet === null && !includeLocal) continue;
          const referenced = ref.sheet ?? tab;
          const rows = dataRows.get(referenced);
          const status = rows === undefined ? 'unknown-tab' : classifyReference(ref.endRow, rows);
          if (status === null) continue;
          const key = `${tab}\u0000${ref.text}\u0000${status}`;
          if (!groups.has(key)) {
            groups.set(key, {
              tab,
              reference: ref.text,
              referencedTab: referenced,
              referencedRows: rows ?? null,
              status,
              cells: [],
            });
          }
          const group = groups.get(key);
          // The address inside the consuming tab, which is what an operator
          // needs to go and look at the formula.
          if (group.cells.length < 3) group.cells.push(`${columnLabel(columnIndex)}${rowIndex + 1}`);
        }
      });
    });
  });

  const order = { 'drops-rows': 0, 'unknown-tab': 1, 'no-headroom': 2 };
  const findings = [...groups.values()].sort(
    (a, b) => order[a.status] - order[b.status] || a.tab.localeCompare(b.tab) || a.reference.localeCompare(b.reference),
  );
  return { tabs: titles, scanned, findings };
}

module.exports = { auditSpreadsheet, classifyReference, lastDataRow, tabRange };
