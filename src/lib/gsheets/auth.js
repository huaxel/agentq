'use strict';

/**
 * Google credential handling for the Sheets client.
 *
 * Four credential shapes, in precedence order:
 *
 *   GOOGLE_ACCESS_TOKEN          a token you already minted (CI, short-lived)
 *   GOOGLE_SERVICE_ACCOUNT_JSON  a service-account key: inline JSON or a path
 *   GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN
 *                                an installed-app client with a refresh token
 *   <home>/data/gsheets-oauth.json
 *                                a refresh token saved by `gsheet login`
 *
 * A service account is the low-friction choice: share the spreadsheet with its
 * `client_email` and no consent screen is involved. The refresh-token shape is
 * what you want to act as yourself on a sheet that is private to you.
 *
 * Tokens and saved OAuth credentials are written in the agentq home (never the
 * checkout) with 0600, so a fresh clone cannot inherit somebody's session and a
 * short-lived token is not re-minted on every call. Nothing here logs a token.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
/** Re-mint this long before expiry rather than racing a 401. */
const EXPIRY_SKEW_MS = 60_000;

/** A non-empty, non-blank string, or null. */
function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Read a service-account key from inline JSON or from the file it names.
 *
 * @param {string} value
 * @returns {{ client_email: string, private_key: string }}
 */
function readServiceAccount(value) {
  const source = value.trimStart().startsWith('{') ? value : fs.readFileSync(value, 'utf8');
  let key;
  try {
    key = JSON.parse(source);
  } catch (error) {
    throw new Error(`GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON: ${error.message}`);
  }
  if (!key || typeof key.client_email !== 'string' || typeof key.private_key !== 'string') {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON needs client_email and private_key');
  }
  return key;
}

/**
 * Read a stored OAuth credential created by `gsheet login`, or null when absent
 * or malformed.
 *
 * @param {string|undefined} file
 * @returns {{ clientId: string, clientSecret: string, refreshToken: string }|null}
 */
function readOAuthFile(file) {
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const clientId = text(raw?.client_id);
    const clientSecret = text(raw?.client_secret);
    const refreshToken = text(raw?.refresh_token);
    if (!clientId || !clientSecret || !refreshToken) return null;
    return { clientId, clientSecret, refreshToken };
  } catch {
    return null;
  }
}

/**
 * Write a JSON file with mode 0600, creating parent directories as needed.
 *
 * @param {string} file
 * @param {unknown} value
 */
function writeSecretJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/**
 * The credential the environment (or stored OAuth file) describes, or null when
 * none is configured.
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {{ oauthFile?: string }} [opts]
 */
function credential(env = process.env, { oauthFile } = {}) {
  const accessToken = text(env.GOOGLE_ACCESS_TOKEN);
  if (accessToken) return { kind: 'access-token', token: accessToken };
  const serviceAccount = text(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  if (serviceAccount) return { kind: 'service-account', key: readServiceAccount(serviceAccount) };
  const clientId = text(env.GOOGLE_CLIENT_ID);
  const clientSecret = text(env.GOOGLE_CLIENT_SECRET);
  const refreshToken = text(env.GOOGLE_REFRESH_TOKEN);
  if (clientId && clientSecret && refreshToken) {
    return { kind: 'refresh-token', clientId, clientSecret, refreshToken, stored: false };
  }
  const stored = readOAuthFile(oauthFile);
  if (stored) {
    return { kind: 'refresh-token', ...stored, stored: true };
  }
  return null;
}

/**
 * Describe the configured credential without revealing any secret.
 *
 * @param {Record<string, string|undefined>} [env]
 * @param {{ oauthFile?: string }} [opts]
 * @returns {string|null}
 */
function describeCredential(env = process.env, { oauthFile } = {}) {
  const cred = credential(env, { oauthFile });
  if (!cred) return null;
  if (cred.kind === 'access-token') return 'GOOGLE_ACCESS_TOKEN';
  if (cred.kind === 'service-account') return `service account ${cred.key.client_email}`;
  if (cred.stored) return `stored OAuth refresh token for client ${cred.clientId}`;
  return `refresh token for client ${cred.clientId}`;
}

/**
 * Sign the assertion a service account exchanges for an access token.
 *
 * @param {{ key: { client_email: string, private_key: string }, now: number, scope?: string }} opts
 * @returns {string}
 */
function signJwt({ key, now, scope = SCOPE }) {
  const seconds = Math.floor(now / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: key.client_email,
    scope,
    aud: TOKEN_URL,
    iat: seconds,
    exp: seconds + 3600,
  })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url');
  return `${unsigned}.${signature}`;
}

/**
 * POST to the token endpoint and return the parsed payload with an absolute
 * expiry timestamp.
 *
 * @param {{ body: Record<string, string>, fetchImpl: Function, now: number }} opts
 * @returns {Promise<{ token: string, refreshToken: string|null, expiresAt: number }>}
 */
async function requestToken({ body, fetchImpl, now }) {
  const response = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  const raw = await response.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  if (!response.ok) {
    const reason = json?.error_description || json?.error || raw.slice(0, 200) || response.statusText;
    throw new Error(`token request failed (${response.status}): ${reason}`);
  }
  if (!json || typeof json.access_token !== 'string') throw new Error('token response had no access_token');
  const lifetime = Number(json.expires_in);
  return {
    token: json.access_token,
    refreshToken: text(json.refresh_token),
    expiresAt: now + (Number.isFinite(lifetime) ? lifetime : 3600) * 1000,
  };
}

/**
 * Exchange a credential for an access token, naming where it came from.
 *
 * @param {ReturnType<typeof credential>} cred
 * @param {{ fetchImpl?: Function, now?: () => number }} [opts]
 * @returns {Promise<{ token: string, expiresAt: number|null, source: string }>}
 */
async function exchange(cred, { fetchImpl = fetch, now = Date.now } = {}) {
  if (cred.kind === 'access-token') return { token: cred.token, expiresAt: null, source: 'GOOGLE_ACCESS_TOKEN' };
  if (cred.kind === 'service-account') {
    const assertion = signJwt({ key: cred.key, now: now() });
    const out = await requestToken({ fetchImpl, now: now(), body: { grant_type: JWT_BEARER, assertion } });
    return { token: out.token, expiresAt: out.expiresAt, source: `service account ${cred.key.client_email}` };
  }
  const out = await requestToken({
    fetchImpl,
    now: now(),
    body: {
      grant_type: 'refresh_token',
      client_id: cred.clientId,
      client_secret: cred.clientSecret,
      refresh_token: cred.refreshToken,
    },
  });
  return { token: out.token, expiresAt: out.expiresAt, source: `refresh token for client ${cred.clientId}` };
}

/**
 * Build the Google OAuth2 consent URL for an installed-app loopback login.
 *
 * @param {{ clientId: string, redirectUri: string, state: string, scope?: string }} opts
 * @returns {string}
 */
function buildAuthorizeUrl({ clientId, redirectUri, state, scope = SCOPE }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

/**
 * Exchange an OAuth authorization code for an access token and refresh token.
 *
 * @param {{ code: string, clientId: string, clientSecret: string, redirectUri: string, fetchImpl?: Function, now?: () => number }} opts
 */
async function exchangeAuthCode({ code, clientId, clientSecret, redirectUri, fetchImpl = fetch, now = Date.now }) {
  return requestToken({
    fetchImpl,
    now: now(),
    body: {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    },
  });
}

/**
 * Run a localhost loopback OAuth2 flow for a Desktop/installed-app client.
 *
 * Binds an ephemeral port on 127.0.0.1, emits the consent URL via `onUrl`,
 * waits for Google's redirect with a matching `state`, exchanges the code, and
 * persists the refresh token (`oauthFile`) and cached access token (`tokenFile`)
 * with mode 0600.
 *
 * @param {{
 *   clientId: string,
 *   clientSecret: string,
 *   oauthFile: string,
 *   tokenFile?: string,
 *   fetchImpl?: Function,
 *   now?: () => number,
 *   onUrl?: (url: string, meta: { redirectUri: string, state: string }) => void,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<{ clientId: string, oauthFile: string, tokenFile: string|null, expiresAt: number }>}
 */
async function loginInstalledApp({
  clientId,
  clientSecret,
  oauthFile,
  tokenFile,
  fetchImpl = fetch,
  now = Date.now,
  onUrl,
  timeoutMs = 180_000,
}) {
  const state = crypto.randomBytes(16).toString('hex');
  const server = http.createServer();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
  const authorizeUrl = buildAuthorizeUrl({ clientId, redirectUri, state });

  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`OAuth login timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();

      const finish = (error, value) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };

      server.on('request', (req, res) => {
        const parsed = new URL(req.url || '/', redirectUri);
        if (parsed.pathname !== '/oauth2callback') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }
        const errorParam = parsed.searchParams.get('error');
        if (errorParam) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Authorization failed: ${errorParam}. You can close this tab.`);
          finish(new Error(`OAuth authorization denied: ${errorParam}`));
          return;
        }
        if (parsed.searchParams.get('state') !== state) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('State mismatch. You can close this tab.');
          finish(new Error('OAuth callback state mismatch'));
          return;
        }
        const authCode = text(parsed.searchParams.get('code'));
        if (!authCode) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Missing authorization code. You can close this tab.');
          finish(new Error('OAuth callback missing code'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('gsheet authorization complete. You can close this tab.');
        finish(null, authCode);
      });

      if (onUrl) onUrl(authorizeUrl, { redirectUri, state });
    });

    const exchanged = await exchangeAuthCode({ code, clientId, clientSecret, redirectUri, fetchImpl, now });
    if (!exchanged.refreshToken) {
      throw new Error('token response had no refresh_token (revoke prior grant or pass prompt=consent)');
    }
    writeSecretJson(oauthFile, {
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: exchanged.refreshToken,
    });
    if (tokenFile) {
      writeCache(tokenFile, {
        token: exchanged.token,
        expiresAt: exchanged.expiresAt,
        source: `stored OAuth refresh token for client ${clientId}`,
      });
    }
    return { clientId, oauthFile, tokenFile: tokenFile ?? null, expiresAt: exchanged.expiresAt };
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

/**
 * A cached token, when it is still comfortably valid.
 *
 * @param {string} file
 * @param {number} now
 * @returns {{ token: string, expiresAt: number, source?: string }|null}
 */
function readCache(file, now) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof value?.token !== 'string' || !Number.isFinite(value?.expiresAt)) return null;
    return value.expiresAt - EXPIRY_SKEW_MS > now ? value : null;
  } catch {
    return null;
  }
}

/**
 * Persist a token for the next call. Best effort: an unwritable cache must not
 * fail a read-only command.
 *
 * @param {string} file
 * @param {{ token: string, expiresAt: number, source?: string }} value
 */
function writeCache(file, value) {
  try {
    writeSecretJson(file, value);
  } catch {
    /* a cache miss only costs a token exchange */
  }
}

/**
 * An access token for the Sheets API.
 *
 * @param {{ env?: Record<string, string|undefined>, fetchImpl?: Function, now?: () => number, tokenFile?: string, oauthFile?: string, cache?: boolean }} [opts]
 * @returns {Promise<string>}
 */
async function getAccessToken({
  env = process.env,
  fetchImpl = fetch,
  now = Date.now,
  tokenFile,
  oauthFile,
  cache = true,
} = {}) {
  if (cache && tokenFile) {
    const cached = readCache(tokenFile, now());
    if (cached) return cached.token;
  }
  const cred = credential(env, { oauthFile });
  if (!cred) {
    throw new Error(
      'no Google credential: set GOOGLE_ACCESS_TOKEN, GOOGLE_SERVICE_ACCOUNT_JSON, ' +
        'GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN, or run `gsheet login`',
    );
  }
  const fresh = await exchange(cred, { fetchImpl, now });
  // An access token supplied by the caller carries no expiry we can trust, so a
  // cache entry for it could never be read back (readCache rejects `expiresAt: 0`).
  // Writing one would only copy a secret onto disk for nothing.
  if (cache && tokenFile && Number.isFinite(fresh.expiresAt) && fresh.expiresAt > 0) {
    writeCache(tokenFile, { token: fresh.token, expiresAt: fresh.expiresAt, source: fresh.source });
  }
  return fresh.token;
}

module.exports = {
  AUTH_URL,
  TOKEN_URL,
  SCOPE,
  credential,
  describeCredential,
  readOAuthFile,
  signJwt,
  exchange,
  buildAuthorizeUrl,
  exchangeAuthCode,
  loginInstalledApp,
  getAccessToken,
  readCache,
  writeCache,
};
