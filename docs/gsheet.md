# gsheet: read and write Google Sheets from a shell

`bin/gsheet.js` moves ranges in and out of a spreadsheet over the Sheets v4 API.
It exists because driving the Sheets web UI — keyboard, canvas grid, name box —
is brittle for anything beyond one cell, while an agent that can `get`, `put`,
`copy`, and `clear` ranges can do real work deterministically.

No dependency was added: Node 22 ships `fetch`, so the client is a thin wrapper
over global `fetch` plus OAuth token exchange (service account JWT or loopback
desktop-app login).

```bash
npm run gsheet -- whoami                                        # which credential is in play
npm run gsheet -- login                                         # loopback OAuth -> <home>/data/gsheets-oauth.json
npm run gsheet -- tabs      <id|url>                            # index, title, sheetId
npm run gsheet -- get       <id|url> 'Score!A1:H25'             # TSV on stdout
npm run gsheet -- get       <id|url> 'Score!A1:H25' --json      # the API's arrays
npm run gsheet -- get       <id|url> 'Score!A1:H25' --formula   # formulas, not values
npm run gsheet -- batch-get <id|url> 'Score!A1:H25' 'Inputs!A1:L32'
npm run gsheet -- put       <id|url> 'Agent Analysis!A1' --file rows.tsv --user
npm run gsheet -- append    <id|url> 'Sheet1!A1:L1'             # TSV from stdin
npm run gsheet -- copy      <id|url> 'Inputs!A31:L31' 'Inputs!A32:L32' --paste formula
npm run gsheet -- clear     <id|url> 'Inputs!A32:L32' --dry-run
```

`<id|url>` accepts either the bare spreadsheet id or the full
`docs.google.com/spreadsheets/d/…` URL. When `AGENTQ_BENCHMARK_SHEET_ID` is
exported, `<id|url>` can be omitted on fixed-arity commands (`tabs`, `get`,
`put`, `append`, `clear`, `copy`) or passed as `-` (including on `batch-get`).

## Credentials

Four shapes, in precedence order (see [`.env.example`](../.env.example)). There
is no default: with none of them the CLI stops and names the variables.

| Shape | Use when |
| --- | --- |
| `GOOGLE_ACCESS_TOKEN` | you already minted a token (CI, short-lived) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` (inline JSON or a path) | a bot writes a sheet you share with its `client_email` |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` + `GOOGLE_REFRESH_TOKEN` | you act as yourself via env vars |
| `<home>/data/gsheets-oauth.json` (from `gsheet login`) | you act as yourself via a one-time loopback browser consent |

The service account is the low-friction shape: no consent screen, no refresh
token to rotate. The trade-off is that the sheet must be shared with the
account, so a brand-new sheet is not readable until you do that once.

For personal OAuth, export `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from a
Desktop OAuth client and run `npm run gsheet -- login` (pass `--no-open` over
SSH to copy the URL manually). The CLI listens on an ephemeral `127.0.0.1` port,
captures the callback, and saves the refresh token at
`<home>/data/gsheets-oauth.json` (`0600`).

A minted access token is cached at `<home>/data/gsheets-token.json` with `0600`,
and `--no-cache` ignores it. Both files live under `AGENTQ_HOME`, never the
checkout, so a fresh clone inherits no session. No command logs a token:
`whoami` prints the credential's *kind*, and `describeCredential` is asserted in
the tests to leak neither the client secret nor the refresh token.

## RAW versus USER_ENTERED

This is the one setting that silently produces the wrong sheet.

- `RAW` (the default) stores text verbatim. Writing `=SUM(A1:A2)` leaves the
  string `=SUM(A1:A2)` in the cell.
- `USER_ENTERED` (`--user`) lets Sheets parse the cell: a leading `=` becomes a
  formula, an ISO date becomes a date, `1,5%` in a comma-decimal locale becomes
  a number.

Use `--user` when you are writing formulas or typed values, and `RAW` when you
are restoring data that must stay byte-identical. Pass `--dry-run` on `put`,
`append`, `clear`, or `copy` to validate ranges and payloads without touching
the spreadsheet.

## Checking a write landed (`--verify`)

A `put` that returns 200 means the request was accepted, not that the cells hold
what you sent: `USER_ENTERED` re-parses every cell, a partial payload leaves the
rest of the range untouched, and a range written to the wrong tab succeeds just
as happily. `--verify` reads the written range back — as `FORMULA` and as
`UNFORMATTED_VALUE` — and exits **1** naming each cell that disagrees. `copy --verify`
applies the same check to a paste, comparing the destination with the source:

```bash
npm run gsheet -- put <id|url> 'Score!C7' --file price.tsv --user --verify
# wrote 1 row(s), 1 cell(s) at Score!C7; read back 1 cell(s), all match
npm run gsheet -- put <id|url> 'Score!C7' --file wrong.tsv --user --verify
# gsheet: 1 of 1 cell(s) did not read back as written at Score!C7:
#   Score!C7: expected "0,5", found "0,55"
```

A cell passes when it reads back as the formula that was sent, as the same text,
or as the same **number** under either decimal convention — `0.7084`, `$0,7084`
and `8 0000` are compared numerically, so a locale that re-renders your input is
not reported as a failure. A single separator followed by exactly three digits
(`1,234`) is treated as ambiguous and accepted under either reading.

What it cannot do is prove the sheet *displays* what you meant: a value that only
matches under a formatting convention this does not model, or a cell whose
number format hides precision, may report a mismatch. A mismatch is worth
reading, not dismissing — it is the only signal that separates "accepted" from
"correct".

## Refusing to overwrite a changed cell (`--expect-file`)

`put` can make a write conditional on the target still holding what you last
read, as a compare-and-swap guard against a concurrent edit. Pass the TSV you
just read as `--expect-file`: the CLI reads the target first and exits **1**
without writing when any cell being overwritten disagrees.

```bash
npm run gsheet -- get <id|url> 'Inputs!B32' > expected.tsv
npm run gsheet -- put <id|url> 'Inputs!B32' --file new.tsv --user --expect-file expected.tsv
# gsheet: 1 of 1 cell(s) at Inputs!B32 changed since you last read them; refusing to write:
#   Inputs!B32: expected "7", found "8"
```

Every cell the payload overwrites is guarded. An **empty** `--expect-file` means
"expect these cells to be blank", not "skip the guard"; Sheets drops trailing
empty cells from a read, so a shorter expected file is padded with empty cells.
An expected file taller or wider than the payload is refused as a usage error
because those cells would silently go unchecked. Comparison uses the same
formula/value and locale-tolerant number rules as `--verify`. `--dry-run` reports
the guard without reading the sheet.

## Testing without Google (`GSHEET_API_BASE`)

`GSHEET_API_BASE` overrides the API root (default
`https://sheets.googleapis.com/v4/spreadsheets`). The suite uses it to run the
real entry point against a local stand-in, which covers argument parsing, exit
codes and the wire format; it does not cover Google's OAuth. Anything you point
it at receives the bearer token, so only set it to a host you control.

## Copying formula rows (`copy`)

`gsheet copy <id|url> <source> <dest> [--paste normal|formula|values|format] [--verify]`
uses Sheets' native `copyPaste` `batchUpdate` request, which shifts relative
references automatically — the exact API equivalent of duplicating a template
row like `Inputs!A31:L31` into `Inputs!A32:L32` before overwriting a single
input cell with `put`. With `--verify` the source is read before the paste and
the destination read back afterwards, so a copy reports the destination cell that
does not hold the source instead of only that the request was accepted. An empty
source is refused rather than "copied".

## Writing a range that other cells depend on

Two failures are worth knowing before you script a write, because both were hit
while maintaining a real workbook:

1. **A lookup range with a hard-coded last row silently drops new rows.** A
   formula like `XLOOKUP(B2, Inputs!$B$2:$B$31, …)` stops seeing row 32, with no
   error — the model simply never appears. Prefer open-ended ranges
   (`Inputs!$B$2:$B`), which follow the data as it grows.
2. **A `FILTER`/`MINIFS` range one row short yields `#N/A`, not a blank.** The
   error then propagates through every dependent cell and can block a row from
   an aggregate entirely.

Neither is detectable from the values alone once an error is masked by
`IFERROR`; `--formula` reads the formulas so you can check the ranges themselves.

### Finding them without opening the sheet (`audit`)

`gsheet audit` reads every formula in the workbook and compares each row-bounded
range with the tab it reads, so both failures above are reported instead of
hunted for:

```bash
npm run gsheet -- audit <id|url>          # cross-tab lookups (the reported class)
npm run gsheet -- audit <id|url> --all    # also ranges local to their own tab
npm run gsheet -- audit <id|url> --json
```

It prints one line per distinct reference and exits **1** when it finds any:

```
status       tab   reference            reads      rows  cells
drops-rows   Score Inputs!$B$2:$B$31    Inputs     34    C2 D7
no-headroom  subs  Sub_Rates!$L$2:$L$52 Sub_Rates  52    E40 F40
```

- `drops-rows` — the range stops **before** the data ends: wrong today, and the
  silent kind, because the missing rows usually surface as `#N/A` or nothing.
- `no-headroom` — the range ends exactly at the last data row: right today, and
  wrong the moment a row is appended.
- `unknown-tab` — the reference names a tab that does not exist.

Ranges that reach past the data are not reported; open-ended ranges (`$B$2:$B`,
`B:B`) cannot fall short and are skipped, as are single cells. References are
grouped, so sixty rows sharing one bad range produce one finding listing which
cells to look at rather than sixty lines.

## Bounds

`put` overwrites the target range cell-for-cell and does not shrink it, so a
payload smaller than the range leaves the remainder untouched — read first or
`clear` trailing rows explicitly. A partial write is legal, so the CLI warns on
stderr rather than failing:

```
gsheet: warning: writing 1 of 3 row(s); Sheet1!A1:B3 keeps its remaining cells
```

Two shapes are refused outright, because the API answers them with an opaque
400 or a silently shifted row:

- a **ragged** payload (rows of different widths) — a forgotten trailing tab
  would move every later field one column left;
- a payload **wider, or on `put` longer**, than its range — `append` may be
  taller than its range marker, since that is how a table grows.

Formatting, merges, sorts, and conditional formats remain out of scope; anything
beyond values and `copyPaste` belongs in Apps Script
(`gscripts/model-catalogs.gs`) or the UI.
