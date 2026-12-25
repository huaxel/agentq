'use strict';

/**
 * The Google Sheets v4 endpoints this project needs, over global `fetch`.
 *
 * `googleapis` is a large dependency tree for a handful of calls, and Node 22
 * ships fetch with `URL`/`URLSearchParams`, so the client stays
 * dependency-free. Every function accepts `fetchImpl` so tests never touch the
 * network.
 *
 * Value semantics matter to callers: `valueInputOption: 'RAW'` stores text
 * verbatim, while `'USER_ENTERED'` lets Sheets parse a leading `=` as a formula
 * and an ISO date as a date. Writing a formula with RAW leaves it as a literal
 * string — the most common way a scripted range write looks wrong.
 */

const BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * The API root to call.
 *
 * `GSHEET_API_BASE` overrides it, which is what lets a test drive the real CLI
 * process against a local stand-in for the API (there is no way to reach Google
 * from CI) and what a proxy or a recorded fixture would point at. Read at call
 * time so the variable can change between runs.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
function apiBase(env = process.env) {
  const override = env?.GSHEET_API_BASE;
  return typeof override === 'string' && override.trim() !== ''
    ? override.trim().replace(/\/+$/, '')
    : BASE;
}

const PASTE_TYPES = {
  normal: 'PASTE_NORMAL',
  formula: 'PASTE_FORMULA',
  values: 'PASTE_VALUES',
  format: 'PASTE_FORMAT',
  PASTE_NORMAL: 'PASTE_NORMAL',
  PASTE_FORMULA: 'PASTE_FORMULA',
  PASTE_VALUES: 'PASTE_VALUES',
  PASTE_FORMAT: 'PASTE_FORMAT',
};

/**
 * Call the API and return parsed JSON, turning an error body into a message
 * that names the status and Google's own reason.
 *
 * @param {{ token: string, url: string, method?: string, body?: unknown, fetchImpl?: Function }} opts
 * @returns {Promise<any>}
 */
async function request({ token, url, method = 'GET', body, fetchImpl = fetch }) {
  const response = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  if (!response.ok) {
    const reason = json?.error?.message || raw.slice(0, 300) || response.statusText;
    const error = new Error(`Sheets API ${response.status}: ${reason}`);
    error.status = response.status;
    error.response = json;
    throw error;
  }
  return json;
}

/**
 * `.../values/<range>` with the range percent-encoded but any `:verb` suffix
 * left for the caller to append.
 *
 * @param {string} spreadsheetId
 * @param {string} range A1 notation, e.g. `Score!A1:H25`
 */
function valuesUrl(spreadsheetId, range) {
  return `${apiBase()}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
}

/**
 * Convert an A1 column label (`A`, `Z`, `AA`) to a 0-based column index.
 *
 * @param {string} label
 * @returns {number}
 */
function columnToIndex(label) {
  let index = 0;
  for (const ch of label.toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index - 1;
}

/**
 * The inverse of `columnToIndex`: a 0-based column index as an A1 label.
 *
 * @param {number} index
 * @returns {string}
 */
function columnLabel(index) {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`invalid column index: ${index}`);
  let label = '';
  let rest = index;
  for (;;) {
    label = String.fromCharCode(65 + (rest % 26)) + label;
    rest = Math.floor(rest / 26) - 1;
    if (rest < 0) break;
  }
  return label;
}

/**
 * The A1 address of one cell in a range, for reporting which cell disagrees.
 *
 * @param {string} range
 * @param {number} row 0-based offset within the range
 * @param {number} column 0-based offset within the range
 * @returns {string} e.g. `Score!C7`
 */
function cellAddress(range, row, column) {
  const grid = parseA1Range(range);
  const sheet = grid.sheetName === null ? '' : `${grid.sheetName}!`;
  const label = columnLabel((grid.startColumnIndex ?? 0) + column);
  return `${sheet}${label}${(grid.startRowIndex ?? 0) + row + 1}`;
}

/**
 * Parse a single A1 endpoint like `$A$1`, `L31`, `B`, or `5`.
 *
 * @param {string} token
 * @returns {{ col: number|null, row: number|null }}
 */
/** Sheets' last column is ZZZ. */
const MAX_COLUMNS = 18278;

function parseA1Endpoint(token) {
  const match = /^\$?([A-Za-z]+)?\$?([0-9]+)?$/.exec(token.trim());
  if (!match || (!match[1] && !match[2])) {
    throw new Error(`invalid A1 cell reference: ${token}`);
  }
  // A bare word such as `Score1` parses as a column label otherwise, giving
  // column 8 826 681 and a range that no longer resembles what was typed.
  const col = match[1] ? columnToIndex(match[1]) : null;
  if (col !== null && (match[1].length > 3 || col >= MAX_COLUMNS)) {
    throw new Error(`invalid A1 column in: ${token}`);
  }
  const row = match[2] ? Number(match[2]) : null;
  if (row !== null && (!Number.isInteger(row) || row < 1)) {
    throw new Error(`invalid A1 row number in: ${token}`);
  }
  return { col, row };
}

/**
 * Parse an A1 range (`Inputs!A31:L31`, `'Agent Analysis'!A1:B2`, `A2:A`) into
 * a sheet name (or null) and 0-based half-open GridRange indices.
 *
 * @param {string} a1
 * @returns {{ sheetName: string|null, startRowIndex?: number, endRowIndex?: number, startColumnIndex?: number, endColumnIndex?: number }}
 */
function parseA1Range(a1) {
  const raw = String(a1 ?? '').trim();
  if (!raw) throw new Error('empty A1 range');

  let sheetName = null;
  let ref = raw;
  if (raw.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'!(.+)$/.exec(raw);
    if (!quoted) throw new Error(`invalid quoted sheet range: ${a1}`);
    sheetName = quoted[1].replace(/''/g, "'");
    ref = quoted[2];
  } else {
    const bang = raw.indexOf('!');
    if (bang !== -1) {
      sheetName = raw.slice(0, bang);
      ref = raw.slice(bang + 1);
    }
  }

  const parts = ref.split(':');
  if (parts.length > 2) throw new Error(`invalid A1 range: ${a1}`);
  const start = parseA1Endpoint(parts[0]);
  const end = parts.length === 2 ? parseA1Endpoint(parts[1]) : start;

  const grid = { sheetName };
  if (start.row !== null) grid.startRowIndex = start.row - 1;
  if (end.row !== null) grid.endRowIndex = end.row;
  if (start.col !== null) grid.startColumnIndex = start.col;
  if (end.col !== null) grid.endColumnIndex = end.col + 1;

  if (grid.startRowIndex !== undefined && grid.endRowIndex !== undefined && grid.startRowIndex >= grid.endRowIndex) {
    throw new Error(`inverted A1 row range: ${a1}`);
  }
  if (
    grid.startColumnIndex !== undefined &&
    grid.endColumnIndex !== undefined &&
    grid.startColumnIndex >= grid.endColumnIndex
  ) {
    throw new Error(`inverted A1 column range: ${a1}`);
  }
  return grid;
}

/**
 * Resolve an A1 range against a workbook's tab list into a Sheets GridRange.
 *
 * @param {string} a1
 * @param {{ title: string, sheetId: number|null }[]} tabs
 */
function toGridRange(a1, tabs) {
  const parsed = parseA1Range(a1);
  let tab;
  if (parsed.sheetName === null) {
    tab = tabs[0];
    if (!tab) throw new Error('spreadsheet has no tabs');
  } else {
    tab = tabs.find((entry) => entry.title === parsed.sheetName);
    if (!tab) {
      const names = tabs.map((entry) => entry.title).join(', ');
      throw new Error(`tab not found: ${parsed.sheetName} (available: ${names || 'none'})`);
    }
  }
  if (tab.sheetId === null || tab.sheetId === undefined) {
    throw new Error(`tab ${tab.title} has no numeric sheetId`);
  }
  const gridRange = { sheetId: tab.sheetId };
  if (parsed.startRowIndex !== undefined) gridRange.startRowIndex = parsed.startRowIndex;
  if (parsed.endRowIndex !== undefined) gridRange.endRowIndex = parsed.endRowIndex;
  if (parsed.startColumnIndex !== undefined) gridRange.startColumnIndex = parsed.startColumnIndex;
  if (parsed.endColumnIndex !== undefined) gridRange.endColumnIndex = parsed.endColumnIndex;
  return gridRange;
}

/**
 * Read a range.
 *
 * @param {{ token: string, spreadsheetId: string, range: string, valueRenderOption?: 'FORMATTED_VALUE'|'UNFORMATTED_VALUE'|'FORMULA', fetchImpl?: Function }} opts
 * @returns {Promise<string[][]>} rows of cells, empty when the range is blank.
 */
async function getValues({ token, spreadsheetId, range, valueRenderOption, fetchImpl }) {
  const query = valueRenderOption ? `?valueRenderOption=${encodeURIComponent(valueRenderOption)}` : '';
  const json = await request({ token, url: valuesUrl(spreadsheetId, range) + query, fetchImpl });
  return json?.values ?? [];
}

/**
 * Read several ranges in a single HTTP request.
 *
 * @param {{ token: string, spreadsheetId: string, ranges: string[], valueRenderOption?: 'FORMATTED_VALUE'|'UNFORMATTED_VALUE'|'FORMULA', fetchImpl?: Function }} opts
 * @returns {Promise<{ range: string, values: string[][] }[]>}
 */
async function batchGetValues({ token, spreadsheetId, ranges, valueRenderOption, fetchImpl }) {
  const params = new URLSearchParams();
  for (const range of ranges) params.append('ranges', range);
  if (valueRenderOption) params.set('valueRenderOption', valueRenderOption);
  const url = `${apiBase()}/${encodeURIComponent(spreadsheetId)}/values:batchGet?${params.toString()}`;
  const json = await request({ token, url, fetchImpl });
  const valueRanges = Array.isArray(json?.valueRanges) ? json.valueRanges : [];
  return valueRanges.map((entry) => ({
    range: entry?.range ?? '',
    values: Array.isArray(entry?.values) ? entry.values : [],
  }));
}

/**
 * Overwrite a range with the given rows.
 *
 * @param {{ token: string, spreadsheetId: string, range: string, values: unknown[][], valueInputOption?: 'RAW'|'USER_ENTERED', fetchImpl?: Function }} opts
 */
async function putValues({ token, spreadsheetId, range, values, valueInputOption = 'RAW', fetchImpl }) {
  return request({
    token,
    method: 'PUT',
    url: `${valuesUrl(spreadsheetId, range)}?valueInputOption=${valueInputOption}`,
    body: { range, majorDimension: 'ROWS', values },
    fetchImpl,
  });
}

/**
 * Append rows after the last non-empty row of a table.
 *
 * @param {{ token: string, spreadsheetId: string, range: string, values: unknown[][], valueInputOption?: 'RAW'|'USER_ENTERED', fetchImpl?: Function }} opts
 */
async function appendValues({ token, spreadsheetId, range, values, valueInputOption = 'RAW', fetchImpl }) {
  return request({
    token,
    method: 'POST',
    url: `${valuesUrl(spreadsheetId, range)}:append?valueInputOption=${valueInputOption}&insertDataOption=INSERT_ROWS`,
    body: { values },
    fetchImpl,
  });
}

/**
 * Clear all values in a range (leaving formatting intact).
 *
 * @param {{ token: string, spreadsheetId: string, range: string, fetchImpl?: Function }} opts
 */
async function clearValues({ token, spreadsheetId, range, fetchImpl }) {
  return request({
    token,
    method: 'POST',
    url: `${valuesUrl(spreadsheetId, range)}:clear`,
    body: {},
    fetchImpl,
  });
}

/**
 * Send one or more structural spreadsheet batchUpdate requests.
 *
 * @param {{ token: string, spreadsheetId: string, requests: object[], fetchImpl?: Function }} opts
 */
async function batchUpdate({ token, spreadsheetId, requests, fetchImpl }) {
  return request({
    token,
    method: 'POST',
    url: `${apiBase()}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    body: { requests },
    fetchImpl,
  });
}

/**
 * Copy a range to another range using Sheets' native copyPaste request, which
 * shifts relative formula references automatically.
 *
 * @param {{ token: string, spreadsheetId: string, sourceRange: string, destRange: string, pasteType?: string, fetchImpl?: Function }} opts
 */
async function copyPaste({ token, spreadsheetId, sourceRange, destRange, pasteType = 'PASTE_NORMAL', fetchImpl }) {
  const resolvedPasteType = PASTE_TYPES[pasteType];
  if (!resolvedPasteType) {
    throw new Error(`unknown paste type: ${pasteType} (use normal, formula, values, or format)`);
  }
  const tabs = sheetTabs(await getSpreadsheet({ token, spreadsheetId, fetchImpl }));
  const source = toGridRange(sourceRange, tabs);
  const destination = toGridRange(destRange, tabs);
  return batchUpdate({
    token,
    spreadsheetId,
    requests: [{ copyPaste: { source, destination, pasteType: resolvedPasteType } }],
    fetchImpl,
  });
}

/**
 * Tab-level metadata: title, numeric id and order.
 *
 * @param {{ token: string, spreadsheetId: string, fetchImpl?: Function }} opts
 */
async function getSpreadsheet({ token, spreadsheetId, fetchImpl }) {
  return request({
    token,
    url: `${apiBase()}/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties`,
    fetchImpl,
  });
}

/**
 * Flatten a metadata response into an ordered tab list.
 *
 * @param {any} metadata
 * @returns {{ title: string, sheetId: number|null, index: number }[]}
 */
function sheetTabs(metadata) {
  const sheets = Array.isArray(metadata?.sheets) ? metadata.sheets : [];
  return sheets
    .map((sheet, index) => ({
      title: sheet?.properties?.title ?? '',
      sheetId: sheet?.properties?.sheetId ?? null,
      index,
    }))
    .filter((tab) => tab.title !== '');
}

module.exports = {
  BASE,
  PASTE_TYPES,
  request,
  valuesUrl,
  apiBase,
  columnToIndex,
  columnLabel,
  cellAddress,
  parseA1Range,
  toGridRange,
  getValues,
  batchGetValues,
  putValues,
  appendValues,
  clearValues,
  batchUpdate,
  copyPaste,
  getSpreadsheet,
  sheetTabs,
};
