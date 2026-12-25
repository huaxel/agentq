'use strict';

/**
 * gsheet CLI, Sheets client and credential handling.
 *
 * Everything here is offline: `fetchImpl` is injected, the token cache and
 * OAuth store live in temp directories, and the service-account key is
 * generated in-process. No test touches a real spreadsheet or the operator's
 * home.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { parseTsv, formatTsv } = require('../src/lib/gsheets/tsv.js');
const auth = require('../src/lib/gsheets/auth.js');
const api = require('../src/lib/gsheets/api.js');
const verify = require('../src/lib/gsheets/verify.js');
const formulas = require('../src/lib/gsheets/formulas.js');
const { run, parseArgs, spreadsheetIdFrom, UsageError, VerificationError } = require('../bin/gsheet.js');

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gsheet-'));

/**
 * A fetch double that records calls and replays canned responses.
 *
 * @param {(url: string, init: object) => { status?: number, body?: string }} responder
 */
function fakeFetch(responder) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, init });
    const { status = 200, body = '' } = responder(url, init) ?? {};
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status >= 200 && status < 300 ? 'OK' : 'Error',
      text: async () => body,
    };
  };
  return { impl, calls };
}

/** Perform a local HTTP GET to a loopback test server. */
function localGet(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });
}

/** A throwaway RSA key pair, so a signed assertion can be verified. */
function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKey, publicKey };
}

const SERVICE_ACCOUNT = 'bot@example.iam.gserviceaccount.com';

test('parseTsv: fields, blank cells and row count', () => {
  assert.deepEqual(parseTsv('a\tb\n1\t\n'), [
    ['a', 'b'],
    ['1', ''],
  ]);
  assert.deepEqual(parseTsv(''), []);
  assert.deepEqual(parseTsv('\n\n'), []);
});

test('parseTsv: CRLF is one line break, not two', () => {
  assert.deepEqual(parseTsv('a\tb\r\nc\td\r\n'), [
    ['a', 'b'],
    ['c', 'd'],
  ]);
});

test('parseTsv: quoted cells keep tabs, newlines and doubled quotes', () => {
  const rows = parseTsv('"has\ttab"\tplain\n"two\nlines"\t"a""b"');
  assert.deepEqual(rows, [
    ['has\ttab', 'plain'],
    ['two\nlines', 'a"b'],
  ]);
});

test('formatTsv quotes only what would break the parse', () => {
  assert.equal(formatTsv([['a', 'b'], ['1', '']]), 'a\tb\n1\t');
  assert.equal(formatTsv([['has\ttab', 'a"b']]), '"has\ttab"\t"a""b"');
  assert.equal(formatTsv([[null, undefined]]), '\t');
});

test('formatTsv -> parseTsv round-trips awkward cells', () => {
  const rows = [['plain', 'has\ttab', 'multi\nline', 'quote"here', '']];
  assert.deepEqual(parseTsv(formatTsv(rows)), rows);
});

test('spreadsheetIdFrom accepts a bare id or a full URL', () => {
  assert.equal(spreadsheetIdFrom('1zZsanmjQfIvV1bPy6cP25kZPbHIxcFMDPGGnhsc0FQc'), '1zZsanmjQfIvV1bPy6cP25kZPbHIxcFMDPGGnhsc0FQc');
  assert.equal(
    spreadsheetIdFrom('https://docs.google.com/spreadsheets/d/1zZ-abc_123/edit?gid=0#gid=0'),
    '1zZ-abc_123',
  );
});

test('parseArgs separates positionals, flags and valued options', () => {
  const parsed = parseArgs(['put', 'id', 'Sheet1!A1', '--user', '--dry-run', '--file', '/tmp/x.tsv']);
  assert.equal(parsed.command, 'put');
  assert.deepEqual(parsed.args, ['id', 'Sheet1!A1']);
  assert.equal(parsed.flags.has('user'), true);
  assert.equal(parsed.flags.has('dry-run'), true);
  assert.equal(parsed.options.file, '/tmp/x.tsv');
  assert.throws(() => parseArgs(['get', '--file']), UsageError);
  assert.throws(() => parseArgs(['get', '--nope']), UsageError);
});

test('parseA1Range converts A1 references into 0-based half-open GridRange indices', () => {
  assert.deepEqual(api.parseA1Range('Inputs!A31:L31'), {
    sheetName: 'Inputs',
    startRowIndex: 30,
    endRowIndex: 31,
    startColumnIndex: 0,
    endColumnIndex: 12,
  });
  assert.deepEqual(api.parseA1Range("'Agent''s Sheet'!$AA$2:$AB$5"), {
    sheetName: "Agent's Sheet",
    startRowIndex: 1,
    endRowIndex: 5,
    startColumnIndex: 26,
    endColumnIndex: 28,
  });
  assert.deepEqual(api.parseA1Range('B2'), {
    sheetName: null,
    startRowIndex: 1,
    endRowIndex: 2,
    startColumnIndex: 1,
    endColumnIndex: 2,
  });
  assert.deepEqual(api.parseA1Range('Inputs!B2:B'), {
    sheetName: 'Inputs',
    startRowIndex: 1,
    startColumnIndex: 1,
    endColumnIndex: 2,
  });
  assert.throws(() => api.parseA1Range('Inputs!A5:A2'), /inverted/);
  assert.throws(() => api.parseA1Range('Inputs!Z1:A1'), /inverted/);
  assert.throws(() => api.parseA1Range('Inputs!???'), /invalid A1/);
});

test('getValues encodes the range and sends the bearer token', async () => {
  const { impl, calls } = fakeFetch(() => ({ body: JSON.stringify({ values: [['a', 'b']] }) }));
  const rows = await api.getValues({ token: 'T', spreadsheetId: 'SID', range: 'Score!A1:B2', fetchImpl: impl });
  assert.deepEqual(rows, [['a', 'b']]);
  assert.equal(calls[0].url, 'https://sheets.googleapis.com/v4/spreadsheets/SID/values/Score!A1%3AB2');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer T');
  assert.equal(calls[0].init.method, 'GET');
});

test('getValues returns [] for a blank range', async () => {
  const { impl } = fakeFetch(() => ({ body: '{}' }));
  assert.deepEqual(await api.getValues({ token: 'T', spreadsheetId: 'S', range: 'A1', fetchImpl: impl }), []);
});

test('batchGetValues requests all ranges in a single GET', async () => {
  const { impl, calls } = fakeFetch(() => ({
    body: JSON.stringify({
      valueRanges: [
        { range: 'Score!A1:B1', values: [['a', 'b']] },
        { range: 'Inputs!A1:A1' },
      ],
    }),
  }));
  const res = await api.batchGetValues({
    token: 'T',
    spreadsheetId: 'SID',
    ranges: ['Score!A1:B1', 'Inputs!A1:A1'],
    valueRenderOption: 'FORMULA',
    fetchImpl: impl,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET');
  assert.match(calls[0].url, /\/values:batchGet\?ranges=Score%21A1%3AB1&ranges=Inputs%21A1%3AA1&valueRenderOption=FORMULA$/);
  assert.deepEqual(res, [
    { range: 'Score!A1:B1', values: [['a', 'b']] },
    { range: 'Inputs!A1:A1', values: [] },
  ]);
});

test('putValues PUTs rows and defaults to RAW', async () => {
  const { impl, calls } = fakeFetch(() => ({ body: JSON.stringify({ updates: { updatedRange: 'A1:B1', updatedCells: 2 } }) }));
  await api.putValues({ token: 'T', spreadsheetId: 'S', range: 'A1:B1', values: [['1', '2']], fetchImpl: impl });
  assert.equal(calls[0].init.method, 'PUT');
  assert.match(calls[0].url, /valueInputOption=RAW$/);
  assert.deepEqual(JSON.parse(calls[0].init.body), { range: 'A1:B1', majorDimension: 'ROWS', values: [['1', '2']] });
});

test('putValues honours USER_ENTERED so a formula is parsed', async () => {
  const { impl, calls } = fakeFetch(() => ({ body: '{}' }));
  await api.putValues({ token: 'T', spreadsheetId: 'S', range: 'A1', values: [['=SUM(B1:B2)']], valueInputOption: 'USER_ENTERED', fetchImpl: impl });
  assert.match(calls[0].url, /valueInputOption=USER_ENTERED$/);
});

test('appendValues POSTs to the :append verb without encoding it', async () => {
  const { impl, calls } = fakeFetch(() => ({ body: '{}' }));
  await api.appendValues({ token: 'T', spreadsheetId: 'S', range: 'Sheet1!A1:B1', values: [['x', 'y']], fetchImpl: impl });
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].url, /Sheet1!A1%3AB1:append\?valueInputOption=RAW&insertDataOption=INSERT_ROWS$/);
});

test('clearValues POSTs to the :clear verb', async () => {
  const { impl, calls } = fakeFetch(() => ({ body: JSON.stringify({ clearedRange: 'Inputs!A32:L32' }) }));
  const res = await api.clearValues({ token: 'T', spreadsheetId: 'S', range: 'Inputs!A32:L32', fetchImpl: impl });
  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].url, /Inputs!A32%3AL32:clear$/);
  assert.equal(res.clearedRange, 'Inputs!A32:L32');
});

test('copyPaste resolves tab sheetIds and sends a batchUpdate copyPaste request', async () => {
  const { impl, calls } = fakeFetch((url) => {
    if (url.includes('fields=properties.title')) {
      return {
        body: JSON.stringify({
          sheets: [
            { properties: { title: 'Score', sheetId: 0 } },
            { properties: { title: 'Inputs', sheetId: 42 } },
          ],
        }),
      };
    }
    return { body: JSON.stringify({ replies: [{}] }) };
  });
  await api.copyPaste({
    token: 'T',
    spreadsheetId: 'SID',
    sourceRange: 'Inputs!A31:L31',
    destRange: 'Inputs!A32:L32',
    pasteType: 'formula',
    fetchImpl: impl,
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/SID:batchUpdate$/);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    requests: [
      {
        copyPaste: {
          source: { sheetId: 42, startRowIndex: 30, endRowIndex: 31, startColumnIndex: 0, endColumnIndex: 12 },
          destination: { sheetId: 42, startRowIndex: 31, endRowIndex: 32, startColumnIndex: 0, endColumnIndex: 12 },
          pasteType: 'PASTE_FORMULA',
        },
      },
    ],
  });
});

test('an API error names the status and Google\'s own reason', async () => {
  const { impl } = fakeFetch(() => ({ status: 403, body: JSON.stringify({ error: { message: 'The caller does not have permission' } }) }));
  await assert.rejects(
    api.getValues({ token: 'T', spreadsheetId: 'S', range: 'A1', fetchImpl: impl }),
    (error) => {
      assert.equal(error.status, 403);
      assert.match(error.message, /Sheets API 403/);
      assert.match(error.message, /does not have permission/);
      return true;
    },
  );
});

test('sheetTabs keeps order and drops unnamed entries', () => {
  const tabs = api.sheetTabs({ sheets: [{ properties: { title: 'Score', sheetId: 1 } }, { properties: {} }, { properties: { title: 'ECI', sheetId: 7 } }] });
  assert.deepEqual(tabs, [
    { title: 'Score', sheetId: 1, index: 0 },
    { title: 'ECI', sheetId: 7, index: 2 },
  ]);
});

test('signJwt produces a verifiable assertion with the Sheets scope', () => {
  const { privateKey, publicKey } = keyPair();
  const now = 1_700_000_000_000;
  const assertion = auth.signJwt({ key: { client_email: SERVICE_ACCOUNT, private_key: privateKey }, now });
  const [header, claim, signature] = assertion.split('.');
  assert.equal(JSON.parse(Buffer.from(header, 'base64url').toString()).alg, 'RS256');
  const payload = JSON.parse(Buffer.from(claim, 'base64url').toString());
  assert.equal(payload.iss, SERVICE_ACCOUNT);
  assert.equal(payload.aud, auth.TOKEN_URL);
  assert.equal(payload.scope, auth.SCOPE);
  assert.equal(payload.iat, 1_700_000_000);
  assert.equal(payload.exp, 1_700_003_600);
  const verified = crypto.createVerify('RSA-SHA256').update(`${header}.${claim}`).verify(publicKey, Buffer.from(signature, 'base64url'));
  assert.equal(verified, true);
});

test('a service account is exchanged for a token and cached', async () => {
  const { privateKey } = keyPair();
  const { impl, calls } = fakeFetch(() => ({ body: JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }) }));
  const env = { GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: SERVICE_ACCOUNT, private_key: privateKey }) };
  const tokenFile = path.join(tempDir(), 'token.json');

  assert.equal(await auth.getAccessToken({ env, fetchImpl: impl, tokenFile }), 'tok-1');
  assert.equal(calls.length, 1);
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(body.get('assertion').split('.').length, 3);

  // The cache satisfies the second call: no second exchange.
  assert.equal(await auth.getAccessToken({ env, fetchImpl: impl, tokenFile }), 'tok-1');
  assert.equal(calls.length, 1);
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token, 'tok-1');
});

test('an expired cache is not reused', async () => {
  const dir = tempDir();
  const tokenFile = path.join(dir, 'token.json');
  auth.writeCache(tokenFile, { token: 'stale', expiresAt: 1000 });
  const { impl, calls } = fakeFetch(() => ({ body: JSON.stringify({ access_token: 'fresh', expires_in: 3600 }) }));
  const env = { GOOGLE_ACCESS_TOKEN: 'ignored-when-cache-misses' };
  assert.equal(await auth.getAccessToken({ env, fetchImpl: impl, tokenFile, now: () => 5_000_000 }), 'ignored-when-cache-misses');
  // GOOGLE_ACCESS_TOKEN needs no exchange, so the stale value simply loses.
  assert.equal(calls.length, 0);
  assert.equal(auth.readCache(tokenFile, 5_000_000), null);
});

test('a refresh token is posted with the installed-app grant', async () => {
  const { impl, calls } = fakeFetch(() => ({ body: JSON.stringify({ access_token: 'tok-r', expires_in: 3599 }) }));
  const env = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REFRESH_TOKEN: 'refresh' };
  const token = await auth.getAccessToken({ env, fetchImpl: impl, tokenFile: path.join(tempDir(), 't.json') });
  assert.equal(token, 'tok-r');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'refresh');
  assert.equal(body.get('client_id'), 'cid');
});

test('loginInstalledApp runs the loopback callback, saves 0600 oauthFile, and feeds subsequent calls', async () => {
  const dir = tempDir();
  const oauthFile = path.join(dir, 'gsheets-oauth.json');
  const tokenFile = path.join(dir, 'gsheets-token.json');
  const { impl, calls } = fakeFetch(() => ({
    body: JSON.stringify({ access_token: 'tok-login', refresh_token: 'ref-saved', expires_in: 3600 }),
  }));

  const result = await auth.loginInstalledApp({
    clientId: 'cid-123',
    clientSecret: 'csec-456',
    oauthFile,
    tokenFile,
    fetchImpl: impl,
    onUrl: (authorizeUrl, { redirectUri, state }) => {
      assert.match(authorizeUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
      assert.match(authorizeUrl, /access_type=offline/);
      assert.match(authorizeUrl, /prompt=consent/);
      // Simulate the browser redirect hitting our local loopback listener.
      localGet(`${redirectUri}?code=auth-code-xyz&state=${state}`).then((res) => {
        assert.equal(res.status, 200);
      });
    },
  });

  assert.equal(result.clientId, 'cid-123');
  assert.equal(fs.statSync(oauthFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'auth-code-xyz');

  // describeCredential sees the stored file without leaking secrets.
  const desc = auth.describeCredential({}, { oauthFile });
  assert.match(desc, /stored OAuth refresh token for client cid-123/);
  assert.doesNotMatch(desc, /csec-456|ref-saved/);

  // Subsequent getAccessToken uses the cached token (no extra fetch).
  assert.equal(await auth.getAccessToken({ env: {}, fetchImpl: impl, oauthFile, tokenFile }), 'tok-login');
  assert.equal(calls.length, 1);
});

test('describeCredential names the credential but never a secret', () => {
  assert.equal(auth.describeCredential({}), null);
  assert.equal(auth.describeCredential({ GOOGLE_ACCESS_TOKEN: 'secret-token' }), 'GOOGLE_ACCESS_TOKEN');
  const described = auth.describeCredential({
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'client-secret-value',
    GOOGLE_REFRESH_TOKEN: 'refresh-token-value',
  });
  assert.match(described, /cid/);
  assert.doesNotMatch(described, /client-secret-value|refresh-token-value/);
});

test('no credential is an error that names the variables', async () => {
  await assert.rejects(auth.getAccessToken({ env: {}, fetchImpl: async () => ({}) }), /GOOGLE_SERVICE_ACCOUNT_JSON/);
});

test('a token request failure surfaces the provider reason', async () => {
  const { impl } = fakeFetch(() => ({ status: 400, body: JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }) }));
  await assert.rejects(
    auth.getAccessToken({
      env: { GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REFRESH_TOKEN: 'r' },
      fetchImpl: impl,
      tokenFile: path.join(tempDir(), 't.json'),
    }),
    /400.*expired or revoked/s,
  );
});

test('gsheet put turns TSV into rows and reports the updated range', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'a\tb\n1\t2\n');
  const { impl, calls } = fakeFetch(() => ({ body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A1:B2', updatedCells: 4 } }) }));
  const output = await run(['put', 'SID', 'Sheet1!A1:B2', '--file', payload, '--user'], {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
  });
  assert.match(output, /wrote 2 row\(s\), 4 cell\(s\) at Sheet1!A1:B2/);
  assert.match(calls[0].url, /valueInputOption=USER_ENTERED$/);
  assert.deepEqual(JSON.parse(calls[0].init.body).values, [
    ['a', 'b'],
    ['1', '2'],
  ]);
});

test('a ragged payload is refused before the write, naming both widths', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'ragged.tsv');
  fs.writeFileSync(payload, 'a\tb\tc\n1\t2\n');
  const exploding = async () => {
    throw new Error('fetch must not run for a ragged payload');
  };
  await assert.rejects(
    run(['put', 'SID', 'Sheet1!A1:C2', '--file', payload], { env: { AGENTQ_HOME: dir }, fetchImpl: exploding }),
    (error) =>
      error instanceof UsageError &&
      /ragged: row 1 has 3 column\(s\), row 2 has 2/.test(error.message),
  );
});

test('a payload larger than its range is refused instead of surfacing an API 400', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'wide.tsv');
  fs.writeFileSync(payload, 'a\tb\tc\n');
  const exploding = async () => {
    throw new Error('fetch must not run for an oversized payload');
  };
  const context = { env: { AGENTQ_HOME: dir }, fetchImpl: exploding };
  await assert.rejects(
    run(['put', 'SID', 'Sheet1!A1:B1', '--file', payload], context),
    /3 column\(s\) but Sheet1!A1:B1 spans 2/,
  );
  const tall = path.join(dir, 'tall.tsv');
  fs.writeFileSync(tall, 'a\nb\nc\n');
  await assert.rejects(run(['put', 'SID', 'Sheet1!A1', '--file', tall], context), /3 row\(s\) but Sheet1!A1 spans 1/);
  await assert.rejects(run(['put', 'SID', 'Sheet1!A1:B2:C3', '--file', tall], context), UsageError);
});

test('put warns when the payload covers only part of the range, and append may grow rows', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'short.tsv');
  fs.writeFileSync(payload, 'a\tb\n');
  const warnings = [];
  const { impl } = fakeFetch(() => ({ body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A1:B3', updatedCells: 2 } }) }));
  const context = {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
    stderr: { write: (chunk) => warnings.push(chunk) },
  };

  // 1 row into a 3-row range: legal, but the last two rows keep their old cells.
  assert.match(await run(['put', 'SID', 'Sheet1!A1:B3', '--file', payload], context), /wrote 1 row\(s\)/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /warning: writing 1 of 3 row\(s\); Sheet1!A1:B3 keeps its remaining cells/);

  // append is expected to be taller than the range marker, so no warning.
  warnings.length = 0;
  assert.match(await run(['append', 'SID', 'Sheet1!A1:B1', '--file', payload], context), /appended 1 row\(s\)/);
  assert.equal(warnings.length, 0);
});

test('gsheet get prints TSV and --json prints arrays', async () => {
  const dir = tempDir();
  const { impl } = fakeFetch(() => ({ body: JSON.stringify({ values: [['x', 'y']] }) }));
  const context = { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: impl };
  assert.equal(await run(['get', 'SID', 'A1:B1'], context), 'x\ty\n');
  assert.equal(await run(['get', 'SID', 'A1:B1', '--json'], context), '[\n  [\n    "x",\n    "y"\n  ]\n]\n');
});

test('gsheet batch-get prints headed TSV blocks and --json prints valueRanges', async () => {
  const dir = tempDir();
  const { impl } = fakeFetch(() => ({
    body: JSON.stringify({
      valueRanges: [
        { range: 'Score!A1:B1', values: [['m', 's']] },
        { range: 'Inputs!A1:B1', values: [['k', 'v']] },
      ],
    }),
  }));
  const context = { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: impl };
  assert.equal(
    await run(['batch-get', 'SID', 'Score!A1:B1', 'Inputs!A1:B1'], context),
    '# Score!A1:B1\nm\ts\n\n# Inputs!A1:B1\nk\tv\n',
  );
  const asJson = JSON.parse(await run(['batch-get', 'SID', 'Score!A1:B1', '--json'], context));
  assert.equal(asJson.length, 2);
  assert.equal(asJson[0].range, 'Score!A1:B1');
});

test('gsheet clear and copy hit the API and support --dry-run without credentials', async () => {
  const dir = tempDir();
  const exploding = async () => {
    throw new Error('fetch must not run during --dry-run');
  };
  assert.match(
    await run(['clear', 'SID', 'Inputs!A32:L32', '--dry-run'], { env: { AGENTQ_HOME: dir }, fetchImpl: exploding }),
    /dry-run: would clear Inputs!A32:L32 in SID/,
  );
  assert.match(
    await run(['copy', 'SID', 'Inputs!A31:L31', 'Inputs!A32:L32', '--paste', 'formula', '--dry-run'], {
      env: { AGENTQ_HOME: dir },
      fetchImpl: exploding,
    }),
    /dry-run: would copy Inputs!A31:L31 -> Inputs!A32:L32 \(PASTE_FORMULA\) in SID/,
  );
  assert.match(
    await run(['put', 'SID', 'Inputs!B32', '--user', '--dry-run'], {
      env: { AGENTQ_HOME: dir },
      stdin: 'openai/gpt-6.3-astra\n',
      fetchImpl: exploding,
    }),
    /dry-run: would put 1 row\(s\), 1 cell\(s\) at Inputs!B32 \(USER_ENTERED\) in SID/,
  );

  const { impl } = fakeFetch((url) => {
    if (url.includes(':clear')) return { body: JSON.stringify({ clearedRange: 'Inputs!A32:L32' }) };
    if (url.includes('fields=properties.title')) return { body: JSON.stringify({ sheets: [{ properties: { title: 'Inputs', sheetId: 5 } }] }) };
    return { body: '{}' };
  });
  const liveCtx = { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: impl };
  assert.equal(await run(['clear', 'SID', 'Inputs!A32:L32'], liveCtx), 'cleared Inputs!A32:L32\n');
  assert.equal(
    await run(['copy', 'SID', 'Inputs!A31:L31', 'Inputs!A32:L32'], liveCtx),
    'copied Inputs!A31:L31 -> Inputs!A32:L32 (PASTE_NORMAL)\n',
  );
});

test('AGENTQ_BENCHMARK_SHEET_ID supplies the spreadsheet id when omitted or passed as "-"', async () => {
  const dir = tempDir();
  const { impl, calls } = fakeFetch((url) => {
    if (url.includes('fields=properties.title')) return { body: JSON.stringify({ sheets: [{ properties: { title: 'Score', sheetId: 1 } }] }) };
    return { body: JSON.stringify({ values: [['ok']], valueRanges: [{ range: 'Score!A1', values: [['ok']] }] }) };
  });
  const env = {
    AGENTQ_HOME: dir,
    GOOGLE_ACCESS_TOKEN: 'T',
    AGENTQ_BENCHMARK_SHEET_ID: 'https://docs.google.com/spreadsheets/d/DEFAULT_SHEET_ID/edit',
  };
  assert.equal(await run(['get', 'Score!A1'], { env, fetchImpl: impl }), 'ok\n');
  assert.match(calls[0].url, /\/DEFAULT_SHEET_ID\/values\/Score!A1$/);
  assert.match(await run(['tabs'], { env, fetchImpl: impl }), /0\tScore\t1/);
  assert.match(await run(['batch-get', '-', 'Score!A1'], { env, fetchImpl: impl }), /# Score!A1\nok/);
  assert.match(await run(['audit'], { env, fetchImpl: impl }), /no brittle lookups across 1 tab\(s\)/);
  assert.match(calls.at(-1).url, /\/DEFAULT_SHEET_ID\/values:batchGet/);
});

test('gsheet tabs prints index, title and sheetId', async () => {
  const dir = tempDir();
  const { impl } = fakeFetch(() => ({ body: JSON.stringify({ sheets: [{ properties: { title: 'Score', sheetId: 11 } }] }) }));
  const output = await run(['tabs', 'SID'], { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: impl });
  assert.equal(output, 'index\ttitle\tsheetId\n0\tScore\t11\n');
});

test('gsheet whoami reports the credential without a network call', async () => {
  const dir = tempDir();
  const output = await run(['whoami'], { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' } });
  assert.equal(output, 'GOOGLE_ACCESS_TOKEN\n');
  assert.match(await run(['whoami'], { env: { AGENTQ_HOME: dir } }), /no Google credential/);
});

test('a usage problem exits 2 and an empty payload is refused', async () => {
  const dir = tempDir();
  await assert.rejects(run(['get', 'SID'], { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: async () => ({}) }), UsageError);
  const empty = path.join(dir, 'empty.tsv');
  fs.writeFileSync(empty, '\n');
  await assert.rejects(
    run(['put', 'SID', 'A1', '--file', empty], { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: async () => ({}) }),
    /payload is empty/,
  );
  await assert.rejects(
    run(['copy', 'SID', 'Inputs!A31:L31', 'Inputs!A32:L32', '--paste', 'bogus'], {
      env: { AGENTQ_HOME: dir },
      fetchImpl: async () => ({}),
    }),
    UsageError,
  );
  await assert.rejects(run(['login'], { env: { AGENTQ_HOME: dir } }), UsageError);
});

test('a usage problem is reported before a credential is needed', async () => {
  const dir = tempDir();
  // env is empty and fetchImpl would fail loudly: neither may be reached.
  const exploding = async () => {
    throw new Error('fetch must not run for a usage error');
  };
  await assert.rejects(
    run(['get', 'SID'], { env: { AGENTQ_HOME: dir }, fetchImpl: exploding }),
    (error) => error instanceof UsageError && /needs a range/.test(error.message),
  );
  await assert.rejects(run(['frobnicate', 'SID', 'A1'], { env: { AGENTQ_HOME: dir }, fetchImpl: exploding }), /unknown command frobnicate/);
  const empty = path.join(dir, 'empty2.tsv');
  fs.writeFileSync(empty, '\n');
  await assert.rejects(run(['put', 'SID', 'A1', '--file', empty], { env: { AGENTQ_HOME: dir }, fetchImpl: exploding }), /payload is empty/);
});

test('numericCandidates reads the conventions a spreadsheet may show', () => {
  const num = verify.numericCandidates;
  assert.deepEqual(num('0.7084'), [0.7084]);
  assert.deepEqual(num('$0,7084'), [0.7084]);
  assert.deepEqual(num('8 0000'), [80000]);
  assert.deepEqual(num('98,8%'), [0.988]);
  assert.deepEqual(num('(1,5)'), [-1.5]);
  assert.deepEqual(num('-2.5'), [-2.5]);
  // A single separator with three digits is genuinely ambiguous: both readings.
  assert.deepEqual(num('1,234').sort(), [1.234, 1234].sort());
  assert.deepEqual(num(''), []);
  assert.deepEqual(num('n/a'), []);
  assert.deepEqual(num('12 apples'), []);
});

test('gsheet put --verify reads the written range back and reports a clean match', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'a\tb\n1\t2\n');
  const renders = [];
  const { impl, calls } = fakeFetch((url) => {
    if (url.includes('valueRenderOption=FORMULA')) {
      renders.push('FORMULA');
      return { body: JSON.stringify({ values: [['a', 'b'], ['1', '2']] }) };
    }
    if (url.includes('valueRenderOption=UNFORMATTED_VALUE')) {
      renders.push('UNFORMATTED_VALUE');
      return { body: JSON.stringify({ values: [['a', 'b'], ['1', '2']] }) };
    }
    return { body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A1:B2', updatedCells: 4 } }) };
  });

  const output = await run(['put', 'SID', 'Sheet1!A1:B2', '--file', payload, '--user', '--verify'], {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
  });
  assert.match(output, /wrote 2 row\(s\), 4 cell\(s\) at Sheet1!A1:B2; read back 4 cell\(s\), all match/);
  assert.deepEqual(renders.sort(), ['FORMULA', 'UNFORMATTED_VALUE']);
  // The write itself was the first call; the two reads follow it.
  assert.equal(calls.length, 3);
  assert.equal(calls[0].init.method, 'PUT');
});

test('gsheet put --verify fails, naming the cell, when the sheet holds something else', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'a\tb\n1\t2\n');
  const { impl } = fakeFetch((url) => {
    // The sheet holds something else, so both renderings agree with each other.
    if (url.includes('valueRenderOption=')) {
      return { body: JSON.stringify({ values: [['a', 'ZZ'], ['1', '2']] }) };
    }
    return { body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A1:B2', updatedCells: 4 } }) };
  });

  await assert.rejects(
    run(['put', 'SID', 'Sheet1!A1:B2', '--file', payload, '--user', '--verify'], {
      env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
      fetchImpl: impl,
    }),
    (error) => {
      // A failed read-back is a real failure (exit 1), not a usage mistake (exit 2).
      assert.equal(error instanceof UsageError, false);
      assert.match(error.message, /1 of 4 cell\(s\) did not read back as written at Sheet1!A1:B2/);
      assert.match(error.message, /Sheet1!B1: expected "b", found "ZZ"/);
      return true;
    },
  );
});

test('--verify compares values, so a locale-rendered number still matches', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'price.tsv');
  fs.writeFileSync(payload, '$0,7084\n');
  const { impl } = fakeFetch((url) => {
    if (url.includes('valueRenderOption=FORMULA')) {
      // The sheet renders the same value with its own decimal mark.
      return { body: JSON.stringify({ values: [['$0.7084']] }) };
    }
    if (url.includes('valueRenderOption=UNFORMATTED_VALUE')) {
      return { body: JSON.stringify({ values: [['0.7084']] }) };
    }
    return { body: JSON.stringify({ updates: { updatedRange: 'Score!C7', updatedCells: 1 } }) };
  });

  const output = await run(['put', 'SID', 'Score!C7', '--file', payload, '--user', '--verify'], {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
  });
  assert.match(output, /read back 1 cell\(s\), all match/);
});

test('append --verify checks the range the API reports, not the table marker', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'x\ty\n');
  const reads = [];
  const { impl } = fakeFetch((url) => {
    //  is the write; everything under  is a read-back.
    if (!url.includes(':append')) {
      reads.push(url);
      return { body: JSON.stringify({ values: [['x', 'y']] }) };
    }
    return { body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A5:B5', updatedCells: 2 } }) };
  });

  const output = await run(['append', 'SID', 'Sheet1!A1:B1', '--file', payload, '--verify'], {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
  });
  assert.match(output, /at Sheet1!A5:B5; read back 2 cell\(s\), all match/);
  assert.equal(reads.length, 2);
  assert.ok(reads.every((url) => url.includes('Sheet1!A5%3AB5')), reads.join('\n'));
});

test('put --expect-file writes when the target still holds what was read', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  const expected = path.join(dir, 'expected.tsv');
  fs.writeFileSync(payload, 'a\tb\n1\t2\n');
  fs.writeFileSync(expected, 'a\tb\n1\t2\n');
  const { impl, calls } = fakeFetch((url) => {
    if (url.includes('valueRenderOption=')) {
      return { body: JSON.stringify({ values: [['a', 'b'], ['1', '2']] }) };
    }
    return { body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A1:B2', updatedCells: 4 } }) };
  });

  const output = await run(
    ['put', 'SID', 'Sheet1!A1:B2', '--file', payload, '--expect-file', expected, '--user'],
    { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: impl },
  );
  assert.match(output, /wrote 2 row\(s\), 4 cell\(s\) at Sheet1!A1:B2/);
  // Two reads (FORMULA and UNFORMATTED_VALUE) precede the single write.
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map((call) => call.init.method), ['GET', 'GET', 'PUT']);
});

test('put --expect-file refuses to overwrite a cell that changed', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  const expected = path.join(dir, 'expected.tsv');
  fs.writeFileSync(payload, 'a\tb\n1\t2\n');
  fs.writeFileSync(expected, 'a\tb\n1\t2\n');
  const { impl, calls } = fakeFetch((url) => {
    if (url.includes('valueRenderOption=')) {
      // Someone edited B2 after the caller read the range.
      return { body: JSON.stringify({ values: [['a', 'b'], ['1', 'ZZ']] }) };
    }
    return { body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A1:B2', updatedCells: 4 } }) };
  });

  await assert.rejects(
    run(['put', 'SID', 'Sheet1!A1:B2', '--file', payload, '--expect-file', expected, '--user'], {
      env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
      fetchImpl: impl,
    }),
    (error) => {
      assert.equal(error instanceof UsageError, false);
      assert.match(error.message, /1 of 4 cell\(s\) at Sheet1!A1:B2 changed since you last read them; refusing to write/);
      assert.match(error.message, /Sheet1!B2: expected "2", found "ZZ"/);
      return true;
    },
  );
  // The guard failed before the write: only the two comparison reads ran.
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.init.method === 'GET'));
});

test('put --expect-file with an empty file guards blank cells instead of skipping them', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  const expected = path.join(dir, 'empty.tsv');
  fs.writeFileSync(payload, 'new\n');
  fs.writeFileSync(expected, '');
  let occupied = true;
  const { impl, calls } = fakeFetch((url) => {
    if (url.includes('valueRenderOption=')) {
      return { body: JSON.stringify(occupied ? { values: [['existing']] } : {}) };
    }
    return { body: JSON.stringify({ updates: { updatedRange: 'Inputs!B32', updatedCells: 1 } }) };
  });
  const context = { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: impl };

  await assert.rejects(
    run(['put', 'SID', 'Inputs!B32', '--file', payload, '--expect-file', expected], context),
    /Inputs!B32: expected "", found "existing"/,
  );
  assert.equal(calls.length, 2, 'the stale write must not run');

  occupied = false;
  const output = await run(['put', 'SID', 'Inputs!B32', '--file', payload, '--expect-file', expected], context);
  assert.match(output, /wrote 1 row\(s\), 1 cell\(s\) at Inputs!B32/);
  assert.equal(calls.at(-1).init.method, 'PUT');
});

test('--expect-file validates command and shape before any credential or network call', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  const wider = path.join(dir, 'wider.tsv');
  const taller = path.join(dir, 'taller.tsv');
  fs.writeFileSync(payload, 'a\tb\n');
  fs.writeFileSync(wider, 'a\tb\tc\n');
  fs.writeFileSync(taller, 'a\nb\n');
  const exploding = async () => {
    throw new Error('fetch must not run for a usage error');
  };
  const context = { env: { AGENTQ_HOME: dir }, fetchImpl: exploding };

  await assert.rejects(
    run(['append', 'SID', 'Sheet1!A1:B1', '--file', payload, '--expect-file', payload], context),
    (error) => error instanceof UsageError && /--expect-file is only valid with put/.test(error.message),
  );
  await assert.rejects(
    run(['put', 'SID', 'Sheet1!A1:B1', '--file', payload, '--expect-file', wider], context),
    (error) => error instanceof UsageError && /--expect-file row 1 has 3 column\(s\) but the payload row has 2/.test(error.message),
  );
  await assert.rejects(
    run(['put', 'SID', 'Sheet1!A1:B1', '--file', payload, '--expect-file', taller], context),
    (error) => error instanceof UsageError && /--expect-file has 2 row\(s\) but the payload has 1/.test(error.message),
  );
  const dry = await run(['put', 'SID', 'Sheet1!A1:B1', '--file', payload, '--expect-file', payload, '--dry-run'], context);
  assert.match(dry, /dry-run: would put 1 row\(s\), 2 cell\(s\) at Sheet1!A1:B1 \(RAW\) in SID if expected cells still match/);
});

// Every other test injects fetchImpl, which proves the client but not the
// program: argument parsing, exit codes, the token cache and the wire format are
// only exercised when the real entry point runs. There is no Google credential
// here, so the API is a local stand-in and GSHEET_API_BASE points at it.
test('the real CLI process writes and verifies against a local stand-in for the API', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'a\tb\n1\t2\n');
  const requests = [];
  let mismatch = false;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      if (req.method === 'PUT') {
        res.end(JSON.stringify({ updates: { updatedRange: 'Sheet1!A1:B2', updatedCells: 4 } }));
        return;
      }
      const values = mismatch ? [['a', 'WRONG'], ['1', '2']] : [['a', 'b'], ['1', '2']];
      res.end(JSON.stringify({ values }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const env = {
    ...process.env,
    AGENTQ_HOME: dir,
    GOOGLE_ACCESS_TOKEN: 'process-boundary-token',
    GSHEET_API_BASE: `http://127.0.0.1:${port}/v4/spreadsheets`,
  };
  const cli = path.join(__dirname, '..', 'bin', 'gsheet.js');
  // The server lives in this process, so the child must run asynchronously:
  // spawnSync would block the event loop that has to answer its HTTP request.
  const put = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, 'put', 'SID', 'Sheet1!A1:B2', '--file', payload, '--user', '--verify'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  try {
    const ok = await put();
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /wrote 2 row\(s\), 4 cell\(s\) at Sheet1!A1:B2; read back 4 cell\(s\), all match/);

    // Wire format, as the API actually received it.
    assert.equal(requests.length, 3);
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].url, '/v4/spreadsheets/SID/values/Sheet1!A1%3AB2?valueInputOption=USER_ENTERED');
    assert.equal(requests[0].headers.authorization, 'Bearer process-boundary-token');
    assert.deepEqual(JSON.parse(requests[0].body), {
      range: 'Sheet1!A1:B2',
      majorDimension: 'ROWS',
      values: [['a', 'b'], ['1', '2']],
    });
    assert.ok(requests.slice(1).every((entry) => entry.method === 'GET'));

    // A caller-supplied access token has no expiry worth caching, so nothing is
    // written: a secret on disk that can never be reused is only a liability.
    assert.equal(fs.existsSync(path.join(dir, 'data', 'gsheets-token.json')), false);

    mismatch = true;
    const bad = await put();
    assert.equal(bad.status, 3, 'a write that landed but did not read back is exit 3, not 1');
    assert.match(bad.stderr, /1 of 4 cell\(s\) did not read back as written at Sheet1!A1:B2/);
    assert.match(bad.stderr, /Sheet1!B1: expected "b", found "WRONG"/);
    assert.equal(bad.stdout, '', 'a failed verification must not print a success line');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('copy --verify compares the destination with the source it was copied from', async () => {
  const dir = tempDir();
  const calls = [];
  const { impl } = fakeFetch((url) => {
    if (url.includes('fields=properties.title')) {
      return { body: JSON.stringify({ sheets: [{ properties: { title: 'Inputs', sheetId: 5 } }] }) };
    }
    if (url.includes('/values/')) {
      calls.push(url);
      // Source read first, then the destination as FORMULA and UNFORMATTED.
      if (url.includes('A31')) return { body: JSON.stringify({ values: [['1']] }) };
      if (url.includes('valueRenderOption=FORMULA')) {
        // The pasted formula shifted a row, which is correct for copyPaste.
        return { body: JSON.stringify({ values: [['=Sheet1!A30']] }) };
      }
      return { body: JSON.stringify({ values: [['1']] }) };
    }
    return { body: JSON.stringify({ replies: [{}] }) };
  });

  const output = await run(['copy', 'SID', 'Inputs!A31', 'Inputs!A32', '--paste', 'formula', '--verify'], {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
  });
  assert.match(output, /copied Inputs!A31 -> Inputs!A32 \(PASTE_FORMULA\); read back 1 cell\(s\), all match/);
  // Source read, destination read twice: the copy itself is a batchUpdate.
  assert.equal(calls.length, 3);
});

test('copy --verify reports the destination cell when the paste did not land', async () => {
  const dir = tempDir();
  const { impl } = fakeFetch((url) => {
    if (url.includes('fields=properties.title')) {
      return { body: JSON.stringify({ sheets: [{ properties: { title: 'Inputs', sheetId: 5 } }] }) };
    }
    if (url.includes('/values/')) {
      if (url.includes('A31')) return { body: JSON.stringify({ values: [['1']] }) };
      return { body: JSON.stringify({ values: [['9']] }) };
    }
    return { body: JSON.stringify({ replies: [{}] }) };
  });

  await assert.rejects(
    run(['copy', 'SID', 'Inputs!A31', 'Inputs!A32', '--verify'], {
      env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
      fetchImpl: impl,
    }),
    (error) => {
      assert.equal(error instanceof UsageError, false);
      assert.match(error.message, /did not read back as written at Inputs!A32/);
      assert.match(error.message, /Inputs!A32: expected "1", found "9"/);
      return true;
    },
  );
});

test('copy --verify refuses an empty source instead of copying nothing', async () => {
  const dir = tempDir();
  const { impl } = fakeFetch((url) => {
    if (url.includes('/values/')) return { body: '{}' };
    return { body: JSON.stringify({ replies: [{}] }) };
  });
  await assert.rejects(
    run(['copy', 'SID', 'Inputs!A40', 'Inputs!A41', '--verify'], {
      env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
      fetchImpl: impl,
    }),
    /nothing to copy: Inputs!A40 is empty/,
  );
});

test('columnLabel inverts columnToIndex across the A-Z, AA boundary', () => {
  for (const [index, label] of [[0, 'A'], [25, 'Z'], [26, 'AA'], [27, 'AB'], [51, 'AZ'], [52, 'BA'], [701, 'ZZ'], [702, 'AAA']]) {
    assert.equal(api.columnLabel(index), label);
    assert.equal(api.columnToIndex(label), index);
  }
  assert.throws(() => api.columnLabel(-1), /invalid column index/);
  assert.equal(api.cellAddress('Sheet1!A1:C3', 2, 1), 'Sheet1!B3');
  assert.equal(api.cellAddress('B2', 0, 0), 'B2');
});

test('append --verify refuses when the API does not say where the rows landed', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'x\ty\n');
  const { impl, calls } = fakeFetch(() => ({
    // A response without `updates`: the marker range is all we would have, and
    // verifying that would compare the payload against the wrong cells.
    body: JSON.stringify({ spreadsheetId: 'SID' }),
  }));
  await assert.rejects(
    run(['append', 'SID', 'Sheet1!A1:B1', '--file', payload, '--verify'], {
      env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
      fetchImpl: impl,
    }),
    (error) => {
      // The append already landed, so this is exit 3 and not 1: a retry-on-1
      // wrapper would otherwise append the same rows twice.
      assert.equal(error instanceof VerificationError, true);
      assert.match(error.message, /did not report where the append landed/);
      return true;
    },
  );
  // Refused after the single write: no read-back was attempted.
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /:append\?/);
});

test('parseRangeRefs reads the reference shapes a real workbook contains', () => {
  // Copied from the workbook: `;` separates arguments, and the fixed ranges are
  // the ones that broke it.
  const filter = '=FILTER(Sub_Rates!$L$2:$L$52;Sub_Rates!$A$2:$A$52=A40;Sub_Rates!$B$2:$B$52=D40)';
  assert.deepEqual(
    formulas.parseRangeRefs(filter).map((ref) => [ref.sheet, ref.startRow, ref.endRow, ref.columns]),
    [
      ['Sub_Rates', 2, 52, 'L:L'],
      ['Sub_Rates', 2, 52, 'A:A'],
      ['Sub_Rates', 2, 52, 'B:B'],
    ],
  );

  // An open range cannot fall short, so it is not reported: `$F$2:$F`.
  const score = '=IFERROR(0,5*(F2-MIN($F$2:$F))/(MAX($F$2:$F)-MIN($F$2:$F))+0,5*(G2-MIN($G$2:$G)))';
  assert.deepEqual(formulas.parseRangeRefs(score), []);

  // But a closed one is, qualified or local.
  assert.deepEqual(
    formulas.parseRangeRefs('=XLOOKUP(B2,Inputs!$B$2:$B$31,$G$2:$G$31)').map((ref) => [ref.sheet, ref.endRow]),
    [['Inputs', 31], [null, 31]],
  );
  assert.deepEqual(
    formulas.parseRangeRefs("='Agent Analysis'!A1:B2").map((ref) => ref.sheet),
    ['Agent Analysis'],
  );
  assert.deepEqual(formulas.parseRangeRefs('=A1+B2').length, 0, 'single cells are not ranges');
});

test('classifyReference separates wrong-now from wrong-on-the-next-row', () => {
  const { classifyReference } = require('../src/lib/gsheets/audit.js');
  assert.equal(classifyReference(51, 52), 'drops-rows'); // the Sub_Rates bug
  assert.equal(classifyReference(52, 52), 'no-headroom'); // today's brittle case
  assert.equal(classifyReference(200, 52), null); // headroom
  assert.equal(classifyReference(2, 0), null); // empty tab
});

test('audit quotes whole-tab ranges so a tab name with a space is readable', async () => {
  const dir = tempDir();
  const urls = [];
  const { impl } = fakeFetch((url) => {
    urls.push(url);
    if (url.includes('fields=properties.title')) {
      return {
        body: JSON.stringify({
          sheets: [
            { properties: { title: 'Agent Analysis', sheetId: 1 } },
            { properties: { title: "Bob's Sheet", sheetId: 2 } },
          ],
        }),
      };
    }
    return { body: JSON.stringify({ valueRanges: [] }) };
  });

  await run(['audit', 'SID'], { env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' }, fetchImpl: impl });
  const reads = urls.filter((url) => url.includes('values:batchGet'));
  assert.equal(reads.length, 2);
  for (const url of reads) {
    assert.ok(url.includes("ranges=%27Agent+Analysis%27"), url);
    assert.ok(url.includes("ranges=%27Bob%27%27s+Sheet%27"), url);
  }
});

test('audit reports the reference that already drops rows, grouped once', async () => {
  const dir = tempDir();
  // Two tabs: a source with 3 data rows, and a consumer whose range stops at row 2,
  // plus a local range with headroom that must not be reported.
  const request = (url) => {
    if (url.includes('fields=properties.title')) {
      return {
        body: JSON.stringify({
          sheets: [{ properties: { title: 'Rate', sheetId: 1 } }, { properties: { title: 'Use', sheetId: 2 } }],
        }),
      };
    }
    if (url.includes('valueRenderOption=FORMULA')) {
      return {
        body: JSON.stringify({
          valueRanges: [
            { range: 'Rate!A1:B3', values: [['a', 'b'], ['x', '1'], ['y', '2']] },
            {
              range: 'Use!A1:A2',
              values: [['=FILTER(Rate!$B$2:$B$2;Rate!$A$2:$A$2=A1)'], ['=SUM($Z$2:$Z$50)']],
            },
          ],
        }),
      };
    }
    return {
      body: JSON.stringify({
        valueRanges: [
          { range: 'Rate!A1:B3', values: [['a', 'b'], ['x', '1'], ['y', '2']] },
          { range: 'Use!A1:A2', values: [['1'], ['2']] },
        ],
      }),
    };
  };
  const { impl } = fakeFetch(request);

  const report = await run(['audit', 'SID', '--json'], {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
  });
  const parsed = JSON.parse(report.output);
  assert.equal(report.exitCode, 1, 'findings must not report success');
  // Rate holds 3 rows; the range stops at row 2.
  // Both references in the formula stop at row 2 while `Rate` holds 3 rows.
  const dropping = parsed.findings.filter((entry) => entry.status === 'drops-rows');
  assert.deepEqual(dropping.map((entry) => entry.reference).sort(), ['Rate!$A$2:$A$2', 'Rate!$B$2:$B$2']);
  assert.ok(dropping.every((entry) => entry.referencedRows === 3));
  assert.deepEqual(dropping[0].cells, ['A1'], 'one cell, not one entry per reference');
  // The local `$Z$2:$Z$50` has headroom and stays out of the report.
  assert.equal(parsed.findings.some((entry) => entry.reference.includes('$Z$')), false);
});

test('audit prints a table and exits 1, or reports clean and exits 0', async () => {
  const dir = tempDir();
  const clean = fakeFetch((url) => {
    if (url.includes('fields=properties.title')) {
      return { body: JSON.stringify({ sheets: [{ properties: { title: 'Rate', sheetId: 1 } }] }) };
    }
    const valueRanges = [{ range: 'Rate!A1:A2', values: [['ok'], ['1']] }];
    return { body: JSON.stringify(url.includes('FORMULA') ? { valueRanges: [{ range: 'Rate!A1:A2', values: [['x'], ['1']] }] } : { valueRanges }) };
  });
  const env = { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' };
  const result = await run(['audit', 'SID'], { env, fetchImpl: clean.impl });
  assert.equal(typeof result, 'string');
  assert.match(result, /no brittle lookups across 1 tab\(s\)/);
});

test('the real CLI process exits 1 for audit findings and 0 when clean', async () => {
  const dir = tempDir();
  let brittle = true;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (req.url.includes('fields=properties.title')) {
      res.end(JSON.stringify({ sheets: [{ properties: { title: 'Rate', sheetId: 1 } }] }));
      return;
    }
    const formula = brittle ? '=SUM($A$2:$A$2)' : '=SUM($A$2:$A$50)';
    if (req.url.includes('valueRenderOption=FORMULA')) {
      res.end(JSON.stringify({ valueRanges: [{ range: 'Rate!A1:A2', values: [[formula], ['x']] }] }));
      return;
    }
    res.end(JSON.stringify({ valueRanges: [{ range: 'Rate!A1:A2', values: [['1'], ['2']] }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const env = {
    ...process.env,
    AGENTQ_HOME: dir,
    GOOGLE_ACCESS_TOKEN: 'audit-token',
    GSHEET_API_BASE: `http://127.0.0.1:${port}/v4/spreadsheets`,
  };
  const audit = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'gsheet.js'), 'audit', 'SID', '--all'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('close', (status) => resolve({ status, stdout }));
  });

  try {
    const found = await audit();
    assert.equal(found.status, 1, 'findings must exit 1, not crash and not succeed');
    assert.match(found.stdout, /^status\ttab\treference\treads\trows\tcells/m);
    assert.match(found.stdout, /no-headroom\tRate\t\$A\$2:\$A\$2\tRate\t2\tA1/);

    brittle = false;
    const clean = await audit();
    assert.equal(clean.status, 0);
    assert.match(clean.stdout, /no brittle lookups across 1 tab\(s\)/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// The review of this comparison found five inputs where a cell that was wrong by
// orders of magnitude compared as matching. A false pass here overwrites good
// data, so each one is pinned.
test('comparison refuses the values that used to match by accident', () => {
  const match = (expected, actual) => verify.cellMatches(expected, '', actual);
  // A dot is a decimal point, never a thousands separator.
  assert.equal(match('1.234', '1234'), false);
  assert.equal(match('0.001', '1'), false);
  assert.equal(match('12.345', '12345'), false);
  // Relative tolerance only: no absolute floor, so a tiny number is not zero and
  // a large one is not allowed to drift by a whole unit.
  assert.equal(match('0.0000000001', '0'), false);
  assert.equal(match('0.0000000005', '0'), false);
  assert.equal(match('1234567890', '1234567891'), false);
  assert.equal(match('100', '100.0000001'), false);
  // Epoch milliseconds and 64-bit ids: a fixed relative epsilon still let a whole
  // unit of drift through at this magnitude, so the allowance is a few ULPs.
  assert.equal(match('1700000000000', '1700000000001'), false);
  assert.equal(match('10000000000', '10000000000.005'), false);
  // ...while genuine representable noise still compares equal.
  assert.equal(match('0.3', '0.30000000000000004'), true);
  // Still tolerant of what a locale legitimately does.
  assert.equal(match('0.7084', '0.7084'), true);
  assert.equal(match('$0,7084', '0.7084'), true);
  assert.equal(match('8 0000', '80000'), true);
  assert.equal(match('98,8%', '0.988'), true);
  assert.equal(match('1,234', '1234'), true);
  assert.equal(match('1,234', '1.234'), true);
});

test('an expected blank does not match a cell holding a space, and booleans match', () => {
  assert.equal(verify.cellMatches('', '', ''), true);
  assert.equal(verify.cellMatches('', '', ' '), false);
  assert.equal(verify.cellMatches('', '=A1', 'x'), false);
  // A whitespace payload is a value of its own, not an expectation of blank.
  assert.equal(verify.cellMatches(' ', ' ', ' '), true);
  assert.equal(verify.cellMatches('\t', '\t', '\t'), true);
  // Sheets renders a boolean as JSON true/false under UNFORMATTED_VALUE.
  assert.equal(verify.cellMatches('TRUE', '', true), true);
  assert.equal(verify.cellMatches('FALSE', '', false), true);
  assert.equal(verify.cellMatches('TRUE', '', false), false);
});

test('audit judges headroom in the column the range reads, not the whole tab', async () => {
  const dir = tempDir();
  // `Rate` has a long notes column A and a short data column B. A range over B
  // stops at row 10, which is all of B: no headroom, but not dropping anything.
  const { impl } = fakeFetch((url) => {
    if (url.includes('fields=properties.title')) {
      return { body: JSON.stringify({ sheets: [{ properties: { title: 'Rate', sheetId: 1 } }] }) };
    }
    if (url.includes('valueRenderOption=FORMULA')) {
      return {
        body: JSON.stringify({ valueRanges: [{ range: 'Rate!A1:B100', values: [['=SUM($B$2:$B$10)']] }] }),
      };
    }
    const rows = Array.from({ length: 100 }, (_, index) => [String(index), index < 10 ? 'x' : '']);
    return { body: JSON.stringify({ valueRanges: [{ range: 'Rate!A1:B100', values: rows }] }) };
  });

  const report = await run(['audit', 'SID', '--all', '--json'], {
    env: { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' },
    fetchImpl: impl,
  });
  const parsed = JSON.parse(report.output);
  // B ends at row 10, so the range has no headroom there but does not drop rows
  // either: reporting `drops-rows` would be a false alarm from column A's length.
  assert.equal(parsed.findings.length, 1, JSON.stringify(parsed.findings));
  assert.equal(parsed.findings[0].status, 'no-headroom');
  assert.equal(parsed.findings[0].referencedRows, 10);
});

test('a tab named with a leading digit still parses', () => {
  assert.deepEqual(formulas.parseRangeRefs('=SUM(2Q26!A1:B2)').map((ref) => ref.sheet), ['2Q26']);
});

test('a bare word is refused as an A1 range instead of becoming an absurd column', async () => {
  assert.throws(() => api.parseA1Range('SUMMARY'), /invalid A1 column/);
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'a\tb\n');
  await assert.rejects(
    run(['put', 'SID', 'Score1', '--file', payload], {
      env: { AGENTQ_HOME: dir },
      fetchImpl: async () => {
        throw new Error('fetch must not run for a bad range');
      },
    }),
    (error) => error instanceof UsageError && /invalid A1 column/.test(error.message),
  );
});

test('login --dry-run refuses instead of starting the OAuth flow', async () => {
  const dir = tempDir();
  await assert.rejects(
    run(['login', '--dry-run', '--client-id', 'c', '--client-secret', 's'], { env: { AGENTQ_HOME: dir } }),
    (error) => error instanceof UsageError && /--dry-run is not valid with login/.test(error.message),
  );
});

test('a caller-supplied access token is never written to the token cache', async () => {
  const dir = tempDir();
  const tokenFile = path.join(dir, 'token.json');
  const token = await auth.getAccessToken({
    env: { GOOGLE_ACCESS_TOKEN: 'short-lived' },
    fetchImpl: async () => {
      throw new Error('no exchange should happen');
    },
    tokenFile,
  });
  assert.equal(token, 'short-lived');
  assert.equal(fs.existsSync(tokenFile), false);
});

test('a read-back that fails after the write reports 3, not 1', async () => {
  const dir = tempDir();
  const payload = path.join(dir, 'rows.tsv');
  fs.writeFileSync(payload, 'a\tb\n');
  const env = { AGENTQ_HOME: dir, GOOGLE_ACCESS_TOKEN: 'T' };

  // The write succeeds, then the read-back 429s. A retry-on-1 wrapper would
  // append the same rows twice, so this must not report 1.
  const rateLimitedReads = fakeFetch((url) => {
    if (url.includes('valueRenderOption')) return { status: 429, body: JSON.stringify({ error: { message: 'Quota exceeded' } }) };
    return { body: JSON.stringify({ updates: { updatedRange: 'Sheet1!A9:B9', updatedCells: 2 } }) };
  });
  for (const command of ['put', 'append']) {
    await assert.rejects(
      run([command, 'SID', 'Sheet1!A1:B1', '--file', payload, '--verify'], { env, fetchImpl: rateLimitedReads.impl }),
      (error) => {
        assert.equal(error instanceof VerificationError, true, `${command} must exit 3`);
        assert.match(error.message, /Quota exceeded.*write had already landed/s);
        return true;
      },
    );
  }

  // The copy *source* read happens before the paste, so a failure there is exit 1.
  const failingSource = fakeFetch((url) => {
    if (url.includes('fields=properties.title')) {
      return { body: JSON.stringify({ sheets: [{ properties: { title: 'Inputs', sheetId: 5 } }] }) };
    }
    if (url.includes('/values/')) return { status: 500, body: JSON.stringify({ error: { message: 'backend error' } }) };
    return { body: JSON.stringify({ replies: [{}] }) };
  });
  await assert.rejects(
    run(['copy', 'SID', 'Inputs!A31', 'Inputs!A32', '--verify'], { env, fetchImpl: failingSource.impl }),
    (error) => {
      assert.equal(error instanceof VerificationError, false, 'nothing was written yet, so this is exit 1');
      assert.match(error.message, /backend error/);
      return true;
    },
  );
});

test('integers compare exactly at any magnitude, and exponent notation parses', () => {
  const match = (expected, actual) => verify.cellMatches(expected, '', actual);
  assert.equal(match('1700000000000000', '1700000000000001'), false);
  assert.equal(match('9007199254740992', '9007199254740994'), false);
  assert.equal(match('1e9', '1000000000'), true);
  assert.equal(match('1.5E3', '1500'), true);
  // Parsed with Number(), so a representable denormal does not collapse to zero.
  assert.deepEqual(verify.numericCandidates('5e-324'), [5e-324]);
  assert.equal(match('5e-324', '0'), false);
});
