'use strict';

/**
 * Orchestrator HTTP routing layer — request parsing, auth, SSE, and every
 * REST endpoint. Pure handler wiring over the database module; the boot and
 * lifecycle code lives in server.js.
 */

const crypto = require('node:crypto');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const dbModule = require('../../queue/db.js');
const { queryReviewInbox } = require('../../queue/review-inbox.js');
const { reviewAttribution, REVIEWABLE_STATUSES } = require('../../core/review-attribution.js');
const { REVIEW_VERDICTS } = require('../../core/track-record.js');
const { classifyOutcome } = require('../../core/path-health.js');
const DASHBOARD_HTML = require('./dashboard-html.js');
const { fetchTaskInputAsync } = require('../../core/task-input.js');
const { validateEnqueueInput } = require('./enqueue-input.js');

// Global event bus for pushing state changes to connected SSE clients.
const taskBus = new EventEmitter();
taskBus.setMaxListeners(50);

// Connected SSE clients for task events.
const sseClients = new Set();
const MAX_SSE_CLIENTS = 100;
const MAX_ISSUE_CAPTURES = 4;
let activeIssueCaptures = 0;

function broadcastSse(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function closeSseClients() {
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  sseClients.clear();
}

// Cache fn()'s result for ttlMs — useful for wrapping a synchronous file
// read that a hot loop (e.g. one per candidate in a single claim request)
// might otherwise call redundantly for data that can't change that fast.
function memoizeWithTtl(fn, ttlMs) {
  let cache = { value: undefined, loadedAt: -Infinity };
  return () => {
    if (Date.now() - cache.loadedAt < ttlMs) return cache.value;
    cache = { value: fn(), loadedAt: Date.now() };
    return cache.value;
  };
}

// Constant-time string compare — avoids leaking the token via response timing.
// Bails false on a length mismatch (timingSafeEqual requires equal-length
// buffers); the token's length is not the secret worth protecting here.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// True when an Authorization header carries the expected bearer token.
function bearerTokenMatches(authHeader, token) {
  if (typeof authHeader !== 'string') return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  return safeEqual(authHeader.slice(prefix.length), token);
}

// --- HTTP helpers ---

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function sendHtml(res, html) {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(html);
}

function sendError(res, msg, status = 400) {
  sendJson(res, { error: msg }, status);
}

function boundedInt(raw, fallback, max, min = 0) {
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function boundedQueryInt(params, name, fallback, max, min = 0) {
  return boundedInt(params.get(name), fallback, max, min);
}

// The claim proof travels as a request header, never in a body or a query
// string: the body is persisted as the task's result and copied into the audit
// event, and a URL lands in access logs. Mirrored by the client in
// src/queue/worker.js (CLAIM_PROOF_HEADER); both sides move together.
const CLAIM_PROOF_HEADER = 'x-agentq-claim-token';

const MAX_HEARTBEAT_CLAIMS = 32;
const MAX_LEASE_MINUTES = 24 * 60;

// A task row as every read and mutation view presents it: the claim proof is
// issued once, in the successful claim response, and is absent everywhere
// else. Deleting the key (rather than nulling it) keeps a claimed row
// indistinguishable from an unclaimed one on every other surface.
function publicTask(task) {
  if (!task || typeof task !== 'object') return task;
  const projected = { ...task };
  delete projected.claim_token;
  return projected;
}

/**
 * The claims a heartbeat asks to renew: one exact task, the proof issued with
 * that claim, and the lease length it was taken with. Absent or empty `claims`
 * means the beat is worker presence only and renews nothing.
 * @throws {Error} with statusCode 400 when the shape is not that protocol
 */
function heartbeatClaims(body) {
  const claims = body.claims;
  if (claims == null) return [];
  const invalid = (why) => {
    const err = new Error(`heartbeat claims: ${why}`);
    err.statusCode = 400;
    return err;
  };
  if (!Array.isArray(claims)) throw invalid('expected an array');
  if (claims.length > MAX_HEARTBEAT_CLAIMS) throw invalid(`at most ${MAX_HEARTBEAT_CLAIMS} entries`);
  return claims.map((claim) => {
    if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
      throw invalid('each entry must be an object');
    }
    const taskId = typeof claim.task_id === 'string' ? claim.task_id.trim() : '';
    const claimToken = typeof claim.claim_token === 'string' ? claim.claim_token.trim() : '';
    if (!taskId || !claimToken) throw invalid('each entry needs task_id and claim_token');
    return {
      taskId,
      claimToken,
      leaseMinutes: boundedInt(claim.lease_minutes, 60, MAX_LEASE_MINUTES, 1),
    };
  });
}

const MAX_JSON_BODY_BYTES = 1_000_000;

function jsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', chunk => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_JSON_BODY_BYTES) {
        const err = new Error(`JSON body exceeds ${MAX_JSON_BODY_BYTES} bytes`);
        err.statusCode = 413;
        fail(err);
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const parsed = body ? JSON.parse(body) : {};
        settled = true;
        resolve(parsed);
      } catch {
        fail(new Error('Malformed JSON body'));
      }
    });
    req.on('error', fail);
  });
}

async function jsonObjectBody(req) {
  const body = await jsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const err = new Error('JSON body must be an object');
    err.statusCode = 400;
    throw err;
  }
  return body;
}

// Media types accepted as a JSON body: application/json plus the structured
// syntax suffix forms (RFC 6839), parameters such as `; charset=utf-8`
// ignored.
function isJsonMediaType(value) {
  if (typeof value !== 'string') return false;
  const mediaType = value.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(mediaType);
}

// True only when the request declares a body. A bodyless POST (worker
// heartbeat, dashboard prune, `curl -X POST .../:id/approve`) sends neither
// Content-Length nor Transfer-Encoding, so requiring a media type there would
// break documented callers without protecting anything.
function declaresBody(req) {
  const contentLength = req.headers['content-length'];
  if (contentLength != null) {
    const length = Number(contentLength);
    return Number.isFinite(length) && length > 0;
  }
  const transferEncoding = req.headers['transfer-encoding'];
  if (typeof transferEncoding !== 'string') return false;
  const value = transferEncoding.trim().toLowerCase();
  return value !== '' && value !== 'identity';
}

function allowedCorsOrigins() {
  return new Set(String(process.env.AGENTQ_CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean));
}

// An Origin header is exactly `scheme://host[:port]`: no userinfo, path, query
// or fragment, and never empty. A value that is none of those cannot come from
// a browser, so it is invalid rather than a host to compare. Returns null when
// the value is not an origin.
function parseOriginHeader(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  return url;
}

function corsOriginAllowed(origin, host) {
  if (origin == null) return true;
  const url = parseOriginHeader(origin);
  if (!url) return false;
  if (allowedCorsOrigins().has(origin)) return true;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const isLoopback = hostname === 'localhost' || hostname === '::1' ||
    (net.isIP(hostname) === 4 && hostname.startsWith('127.'));
  return isLoopback && url.host === host;
}

// Methods that cannot change state. Every other method is a mutation the CSRF
// checks below apply to.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Sec-Fetch-Site values a browser sends when the initiating page is not this
// origin: another site, or a sibling subdomain of the same site.
const CROSS_SITE_FETCH = new Set(['cross-site', 'same-site']);

function isCrossSiteFetch(req) {
  const value = req.headers['sec-fetch-site'];
  return typeof value === 'string' && CROSS_SITE_FETCH.has(value.trim().toLowerCase());
}

async function handleRequest(req, res, db, resolveAutoModel = null, options = {}) {
  try {
    const url = new URL(req.url, `http://localhost`);
    const pathname = url.pathname;
    const params = url.searchParams;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');

    // Requests without Origin (CLI and ordinary navigation) need no CORS
    // headers. Browser origins are accepted only for an exact configured
    // origin or an exact loopback Origin/Host pair; arbitrary Host reflection
    // would remain vulnerable to Host spoofing and DNS rebinding.
    const origin = req.headers.origin;
    const originAllowed = corsOriginAllowed(origin, req.headers.host || '');
    if (origin) res.setHeader('Vary', 'Origin');
    if (origin && originAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    // CORS response headers alone do not prevent CSRF: a denied cross-origin
    // POST is still delivered (a simple/form request is not gated by the
    // preflight), so it can reach a mutating endpoint such as
    // POST /api/tasks/next. Refuse the request before routing so an unreadable
    // response has no side effect.
    if (!originAllowed) { sendError(res, 'CORS origin denied', 403); return; }
    // Fetch metadata covers what an Origin check cannot: not every cross-site
    // request carries an Origin. An unsafe method that a browser announces as
    // cross-site (or same-site) is refused unless its Origin is one explicitly
    // allowed above, so a configured CORS client keeps working while a request
    // with no Origin at all (CLI, worker, curl) is still judged by the CORS and
    // auth rules that follow.
    if (!SAFE_METHODS.has(String(req.method || '').toUpperCase()) && isCrossSiteFetch(req)
        && !(origin && originAllowed)) {
      sendError(res, 'cross-site request denied', 403);
      return;
    }
    if (req.method === 'OPTIONS') {
      if (!origin) { sendError(res, 'CORS origin required', 403); return; }
      res.writeHead(204); res.end(); return;
    }

    // Dashboard (static HTML shell — no live data embedded; safe to serve
    // without auth since it only fetches /api/* client-side, which IS gated).
    if (pathname === '/' || pathname === '/dashboard') {
      sendHtml(res, DASHBOARD_HTML);
      return;
    }

    // Auth check for the whole API when AUTH_TOKEN is set. This covers every
    // method, not just POST: claiming a task mutates state, and plain reads
    // (task prompts/repos, usage/spend, workers) are themselves sensitive once
    // the server is reachable beyond localhost (--host 0.0.0.0).
    //
    // Order of the gates, which is what a caller observes:
    //   denied CORS origin / cross-site fetch metadata -> 403, before routing
    //   AUTH_TOKEN                                     -> 401
    //   /api/tasks/next method                         -> 405
    //   body without a JSON media type                 -> 415
    //   route                                          -> handler or 404
    const authHeader = req.headers.authorization;
    const token = process.env.AUTH_TOKEN;
    if (token && !bearerTokenMatches(authHeader, token)) {
      sendError(res, 'Unauthorized', 401);
      return;
    }

    // Claiming is a mutation, so it is POST-only: a GET that claims is exactly
    // what a cross-site link or an <img> tag can trigger, and no client claims
    // with GET — the worker posts, bodyless. Checked here, after auth (an
    // unauthenticated caller learns nothing about the endpoint) and before the
    // media-type gate (the method decides the answer: 405 wins over 415). Any
    // other method gets this explicit 405 rather than falling through to 404.
    if (pathname === '/api/tasks/next' && req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({ error: 'POST required to claim a task' }));
      return;
    }

    // A request that actually carries a body must declare it as JSON before
    // any handler parses it. Placed after auth and the claim method gate so an
    // unauthenticated caller learns nothing about an endpoint's contract;
    // bodyless requests stay accepted (see declaresBody).
    if (declaresBody(req) && !isJsonMediaType(req.headers['content-type'])) {
      sendError(res, 'Content-Type must be application/json', 415);
      return;
    }

    // --- SSE event stream ---
    // Real-time dashboard updates: one connection, push frames as tasks and
    // workers change state. It sits behind the AUTH_TOKEN gate above, like
    // every other /api read. It used to sit in front of that gate and take the
    // token from the query string, because EventSource cannot send a header —
    // which put a live credential in access logs, browser history and Referer.
    // The dashboard reads the stream with a fetch that sends Authorization, so
    // a header is the only way in.
    if (pathname === '/api/events' && req.method === 'GET') {
      // A `token` in the URL is refused even when a valid Authorization header
      // accompanies it, and even when no token is configured at all: easing
      // either case would keep the leak working for whoever copied an old URL.
      // The answer names the rule and never echoes the submitted value.
      if (params.has('token')) {
        sendError(res, 'tokens are not accepted in the URL; send Authorization: Bearer', 400);
        return;
      }
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        sendError(res, 'Too many event-stream clients', 503);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // --- Task routes ---

    if (pathname === '/api/tasks') {
      if (req.method === 'POST') return await handleCreateTask(req, res, db, options);
      if (req.method === 'GET') return await handleListTasks(req, res, db, params);
    }

    if (pathname.match(/^\/api\/tasks\/[a-f0-9-]+$/) && req.method === 'GET') {
      const id = pathname.split('/')[3];
      return await handleGetTask(res, db, id);
    }

    if (/^\/api\/tasks\/[a-f0-9-]+\/review$/.test(pathname) && req.method === 'POST') {
      return await handleReviewTask(req, res, db, pathname.split('/')[3]);
    }

    if (pathname.match(/^\/api\/tasks\/[a-f0-9-]+\/result$/) && req.method === 'POST') {
      const id = pathname.split('/')[3];
      return await handleCompleteTask(req, res, db, id);
    }

    if (pathname === '/api/tasks/next') {
      return await handleClaimTask(req, res, db, params, resolveAutoModel);
    }

    // --- Worker routes ---

    if (pathname === '/api/workers' && req.method === 'POST') {
      return await handleRegisterWorker(req, res, db);
    }

    if (pathname.match(/^\/api\/workers\/[^/]+\/heartbeat$/) && req.method === 'POST') {
      const id = pathname.split('/')[3];
      // A beat proves the worker is alive, and renews exactly the claims it
      // names — each with the proof issued for that claim and the lease length
      // it was taken with. A beat that names no claim is worker presence only:
      // it extends no task lease, and carrying a worker id alone is not proof
      // of holding anything (recoverExpiredTasks must be able to re-pend a
      // claim whose worker went away, even one this worker id used to hold).
      try {
        const claims = heartbeatClaims(await jsonObjectBody(req));
        dbModule.heartbeatWorker(db, id);
        for (const claim of claims) {
          dbModule.renewTaskClaimLease(db, claim.taskId, id, claim.claimToken, claim.leaseMinutes);
        }
      } catch (e) { return sendError(res, e.message, e.statusCode || 400); }
      broadcastSse('heartbeat', { worker: id, ts: new Date().toISOString() });
      sendJson(res, { ok: true });
      return;
    }

    if (pathname === '/api/workers' && req.method === 'GET') {
      return sendJson(res, dbModule.listWorkers(db));
    }

    // --- Usage routes ---

    if (pathname === '/api/usage') {
      const days = boundedQueryInt(params, 'days', 7, 3650, 1);
      return sendJson(res, dbModule.getTotalUsage(db, days));
    }

    // --- JSONL export route ---

    if (pathname === '/api/export/jsonl' && req.method === 'GET') {
      return handleJsonlExport(res, db);
    }

    // --- Rate limit routes ---

    if (pathname === '/api/rate-limits') {
      return sendJson(res, dbModule.getRateLimits(db));
    }

    // --- Utilization route ---

    if (pathname === '/api/utilization') {
      const provider = params.get('provider') || undefined;
      const model = params.get('model') || undefined;
      const util = provider
        ? dbModule.getProviderUtilization(db, provider, model)
        : dbModule.listUtilization(db);
      return sendJson(res, util);
    }

    if (pathname === '/api/reviews/inbox' && req.method === 'GET') {
      return sendJson(res, queryReviewInbox(db, boundedQueryInt(params, 'limit', 20, 100, 1)));
    }

    // --- Approval routes ---

    if (pathname === '/api/tasks/pending-approvals') {
      const limit = boundedQueryInt(params, 'limit', 50, 1000, 1);
      return sendJson(res, dbModule.listPendingApprovals(db, limit).map(publicTask));
    }

    if (pathname.match(/^\/api\/tasks\/[a-f0-9-]+\/approve$/) && req.method === 'POST') {
      const id = pathname.split('/')[3];
      return await handleApproveTask(req, res, db, id);
    }

    if (pathname.match(/^\/api\/tasks\/[a-f0-9-]+\/reject$/) && req.method === 'POST') {
      const id = pathname.split('/')[3];
      return await handleRejectTask(req, res, db, id);
    }

    // --- Worker staleness ---

    if (pathname === '/api/workers/stale' && req.method === 'GET') {
      const maxAge = boundedQueryInt(params, 'maxAge', 120, 31_536_000, 1); // seconds
      const cutoff = new Date(Date.now() - maxAge * 1000).toISOString();
      const stale = db.prepare(
        'SELECT * FROM workers WHERE last_seen < ?',
      ).all(cutoff);
      return sendJson(res, stale);
    }

    // --- Task pruning ---

    if (pathname === '/api/tasks/prune' && req.method === 'POST') {
      const maxAgeDays = boundedQueryInt(params, 'maxAgeDays', 30, 3650, 1);
      const result = dbModule.pruneCompletedTasks(db, maxAgeDays);
      broadcastSse('tasks-pruned', result);
      return sendJson(res, result);
    }

    // --- Task deletion ---

    if (pathname.match(/^\/api\/tasks\/[a-f0-9-]+$/) && req.method === 'DELETE') {
      const id = pathname.split('/')[3];
      try {
        const result = dbModule.pruneTask(db, id);
        broadcastSse('task-deleted', { id });
        return sendJson(res, result);
      } catch (e) { return sendError(res, e.message, e.statusCode || 400); }
    }

    // --- Task update (priority, prompt) ---

    if (pathname.match(/^\/api\/tasks\/[a-f0-9-]+$/) && req.method === 'PATCH') {
      const id = pathname.split('/')[3];
      try {
        const body = await jsonObjectBody(req);
        // One validated, pending-only update: both supplied fields land or
        // neither does, and the event below fires only when it was applied.
        const task = publicTask(dbModule.updatePendingTask(db, id, {
          priority: body.priority,
          prompt: body.prompt,
        }));
        broadcastSse('task-updated', task);
        return sendJson(res, task);
      } catch (e) { return sendError(res, e.message, e.statusCode || 400); }
    }

    // --- Bulk operations ---

    if (pathname === '/api/tasks/bulk/approve' && req.method === 'POST') {
      try {
        const body = await jsonObjectBody(req);
        const ids = body.ids || [];
        const approvedBy = body.approved_by || 'admin';
        const results = dbModule.bulkApproveTasks(db, ids, approvedBy);
        broadcastSse('tasks-bulk-updated', results);
        return sendJson(res, results);
      } catch (e) { return sendError(res, e.message, e.statusCode || 400); }
    }

    if (pathname === '/api/tasks/bulk/reject' && req.method === 'POST') {
      try {
        const body = await jsonObjectBody(req);
        const ids = body.ids || [];
        const rejectedBy = body.rejected_by || 'admin';
        const reason = body.reason || null;
        const results = dbModule.bulkRejectTasks(db, ids, rejectedBy, reason);
        broadcastSse('tasks-bulk-updated', results);
        return sendJson(res, results);
      } catch (e) { return sendError(res, e.message, e.statusCode || 400); }
    }

    if (pathname === '/api/tasks/bulk/delete' && req.method === 'POST') {
      try {
        const body = await jsonObjectBody(req);
        const ids = body.ids || [];
        const results = dbModule.bulkDeleteTasks(db, ids);
        broadcastSse('tasks-bulk-updated', results);
        return sendJson(res, results);
      } catch (e) { return sendError(res, e.message, e.statusCode || 400); }
    }

    // --- Export ---

    if (pathname === '/api/tasks/export' && req.method === 'GET') {
      const format = params.get('format') || 'jsonl';
      const status = params.get('status') || undefined;
      const limit = boundedQueryInt(params, 'limit', 1000, 10_000, 1);
      if (format === 'csv') {
        const csv = dbModule.exportTasksAsCsv(db, { status, limit });
        res.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': 'attachment; filename="tasks.csv"',
        });
        return res.end(csv);
      }
      const jsonl = dbModule.exportTasksAsJsonl(db, { status, limit });
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Content-Disposition': 'attachment; filename="tasks.jsonl"',
      });
      return res.end(jsonl);
    }

    // --- Jules sessions ---

    if (pathname === '/api/jules-sessions' && req.method === 'GET') {
      const state = params.get('state') || undefined;
      const limit = boundedQueryInt(params, 'limit', 50, 1000, 1);
      const sessions = dbModule.listJulesSessions(db, { state, limit });
      return sendJson(res, sessions);
    }

    if (pathname === '/api/jules-sessions/inflight' && req.method === 'GET') {
      const sessions = dbModule.findInflightJulesSessions(db);
      return sendJson(res, sessions);
    }

    // 404
    sendError(res, 'Not found', 404);
  } catch (err) {
    sendError(res, err.message || 'Internal error', err.statusCode || 500);
  }
}

// --- Task handlers ---

async function handleCreateTask(req, res, db, options = {}) {
  try {
    const body = await jsonObjectBody(req);
    // One validation pass, then one insert: the body is not trusted field by
    // field. Every accepted field is named, typed and bounded in
    // enqueue-input.js, unknown and orchestrator-owned fields are refused, and
    // a reserved source (which would let a local worker claim an unapproved
    // task) can never be minted here. Nothing is captured and nothing is
    // inserted unless the whole request is valid.
    const { task, capture } = validateEnqueueInput(body, { subscriptions: options.config?.paths });
    if (capture) {
      if (activeIssueCaptures >= MAX_ISSUE_CAPTURES) {
        sendError(res, 'Issue input capture is busy; retry enqueueing later.', 503);
        return;
      }
      const captureIssueInput = options.captureIssueInput || fetchTaskInputAsync;
      activeIssueCaptures++;
      try {
        task.prompt = JSON.stringify(await captureIssueInput(capture.repo, capture.issue_num));
      } finally { activeIssueCaptures--; }
    }
    // Enforce trust gate: untrusted tasks always require approval, full stop —
    // approval can only happen after creation, via the dedicated
    // POST /api/tasks/:id/approve endpoint (approveTask), which is the only
    // code path that ever persists approved_by. A creation body cannot name
    // approved_by at all (validateEnqueueInput refuses it), so no client can
    // claim pre-approval for free.
    if (task.trust_level === 'untrusted') {
      task.approval_required = 1;
    }
    const created = publicTask(dbModule.createTask(db, task));
    broadcastSse('task-created', created);
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(created));
  } catch (e) { sendError(res, e.message, e.statusCode || 400); }
}

function handleGetTask(res, db, id) {
  const task = dbModule.getTask(db, id);
  if (!task) return sendError(res, 'Task not found', 404);
  const events = dbModule.listTaskEvents(db, id);
  sendJson(res, { ...publicTask(task), events, review_offer: reviewOffer(db, task, events) });
}

// A revision, not a credential. Bind the write to the displayed task row and
// latest immutable event, including requeues which may reset attempt counts.
function reviewOffer(db, task, events) {
  if (!REVIEWABLE_STATUSES.includes(task.status) || db.prepare('SELECT 1 FROM reviews WHERE task_id=? LIMIT 1').get(task.id)) return null;
  let attribution;
  try { attribution = reviewAttribution(task, events); } catch { return null; }
  const revision = crypto.createHash('sha256').update(JSON.stringify([task, events.at(-1)?.id])).digest('hex');
  return { ...attribution, revision };
}

async function handleReviewTask(req, res, db, id) {
  const body = await jsonObjectBody(req);
  if (Object.keys(body).some(k => !['revision', 'verdict', 'note'].includes(k)) ||
      !REVIEW_VERDICTS.includes(body.verdict) || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision) ||
      (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 2000))) {
    return sendError(res, 'Expected a revision, a review verdict and an optional note (max 2000 characters)', 400);
  }
  db.exec('BEGIN IMMEDIATE');
  let review;
  try {
    const task = dbModule.getTask(db, id);
    if (!task) throw Object.assign(new Error('Task not found'), { statusCode: 404 });
    const offer = reviewOffer(db, task, dbModule.listTaskEvents(db, id));
    if (!offer || offer.revision !== body.revision) {
      throw Object.assign(new Error('Task changed, already reviewed, or not reviewable. Inspect it again.'), { statusCode: 409 });
    }
    review = dbModule.addReview(db, { taskId: id, model: offer.model, tier: offer.tier,
      verdict: body.verdict, note: body.note, reviewer: 'dashboard' });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return sendJson(res, review, 201);
}

function handleListTasks(req, res, db, params) {
  const status = params.get('status');
  const kind = params.get('kind');
  const limit = boundedQueryInt(params, 'limit', 50, 1000, 1);
  const offset = boundedQueryInt(params, 'offset', 0, 10_000_000, 0);
  sendJson(res, dbModule.listTasks(db, { status, kind, limit, offset }).map(publicTask));
}

function handleClaimTask(req, res, db, params, resolveAutoModel = null) {
  const kind = params.get('kind') || undefined;
  const model = params.get('model') || undefined;
  const modelOverride = params.get('modelOverride') || undefined;
  if (modelOverride && (kind !== 'feedback' || model)) {
    sendJson(res, { error: 'modelOverride is only supported for feedback claims without model filtering' }, 400);
    return;
  }
  const maxAttempts = boundedQueryInt(params, 'maxAttempts', 3, 100, 1);
  const workerId = params.get('worker') || 'http-api';
  const leaseMinutes = boundedQueryInt(params, 'leaseMinutes', 60, 24 * 60, 1);

  const task = dbModule.claimNextTask(db, workerId, { kind, model, modelOverride, maxAttempts, resolveAutoModel, leaseMinutes });
  if (!task) { res.writeHead(204); res.end(); return; }
  // This response is the only place the claim proof is ever issued: the
  // events, the read views and the exports project it out, and no-store keeps
  // it out of any cache between here and the worker that must report with it.
  res.setHeader('Cache-Control', 'no-store');
  broadcastSse('task-claimed', publicTask(task));
  sendJson(res, task);
}

async function handleCompleteTask(req, res, db, taskId) {
  try {
    const body = await jsonObjectBody(req);
    const worker = typeof body.worker === 'string' ? body.worker.trim() : '';
    if (!worker) {
      const err = new Error('worker identity is required');
      err.statusCode = 400;
      throw err;
    }
    // The proof, not the worker name, decides which run this report belongs
    // to: a worker whose claim was re-pended and re-claimed (by itself or by
    // a peer) must not overwrite the fresher run's result. claim_token and
    // claimToken are stripped from the body so a caller that sends the proof
    // in both places still never gets it persisted with the result.
    const claimToken = typeof req.headers[CLAIM_PROOF_HEADER] === 'string'
      ? req.headers[CLAIM_PROOF_HEADER].trim()
      : '';
    if (!claimToken) {
      const err = new Error('claim proof is required');
      err.statusCode = 400;
      throw err;
    }
    const { claim_token: _bodyToken, claimToken: _bodyCamelToken, ...payload } = body;
    const status = payload.status || 'succeeded';
    dbModule.completeTask(db, taskId, { status, ...payload }, { claimedBy: worker, claimToken });
    const updated = publicTask(dbModule.getTask(db, taskId));
    recordCompletionOutcome(db, updated);
    broadcastSse('task-completed', updated);
    sendJson(res, { ok: true });
  } catch (e) { sendError(res, e.message, e.statusCode || 400); }
}

/**
 * Record one attempt's outcome for the path it ran on.
 *
 * A remote worker reports through this route; its own OrchestratorSource
 * never writes outcomes (the queue lives here), so this is the single
 * server-side writer. The classification rule is the same shared function the
 * local runner uses, and the path is the provider the claim stored. A
 * completion that was rejected never reaches here (completeTask throws), so
 * only accepted attempts are counted. Recording must not fail the request.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {ReturnType<typeof dbModule.getTask>} task
 */
function recordCompletionOutcome(db, task) {
  const provider = task && typeof task.provider === 'string' ? task.provider : '';
  if (!provider) return;
  let completion = {};
  try { completion = task.result ? JSON.parse(task.result) : {}; } catch { completion = {}; }
  try {
    dbModule.recordPathOutcome(db, {
      path: provider,
      model: task.model ?? null,
      taskId: task.id,
      outcome: classifyOutcome({
        exitCode: typeof completion.exit === 'number' ? completion.exit : null,
        verified: typeof completion.verified === 'number' ? completion.verified : null,
        status: typeof completion.status === 'string' ? completion.status : null,
      }),
    });
  } catch (error) {
    console.error(`task ${task.id}: path outcome not recorded (${error instanceof Error ? error.message : String(error)})`);
  }
}

// --- Approval handlers ---

async function handleApproveTask(req, res, db, taskId) {
  try {
    const body = await jsonObjectBody(req);
    const approvedBy = body.approved_by || body.approvedBy || 'admin';
    const task = publicTask(dbModule.approveTask(db, taskId, approvedBy));
    broadcastSse('task-approved', task);
    sendJson(res, task);
  } catch (e) { sendError(res, e.message, e.statusCode || 400); }
}

async function handleRejectTask(req, res, db, taskId) {
  try {
    const body = await jsonObjectBody(req);
    const rejectedBy = body.rejected_by || body.rejectedBy || 'admin';
    const reason = body.reason || null;
    const task = publicTask(dbModule.rejectTask(db, taskId, rejectedBy, reason));
    broadcastSse('task-rejected', task);
    sendJson(res, task);
  } catch (e) { sendError(res, e.message, e.statusCode || 400); }
}

// --- Worker handlers ---

async function handleRegisterWorker(req, res, db) {
  try {
    const body = await jsonObjectBody(req);
    const worker = dbModule.registerWorker(db, body);
    broadcastSse('worker-updated', worker);
    sendJson(res, worker);
  } catch (e) { sendError(res, e.message, e.statusCode || 400); }
}

// --- JSONL export ---

async function handleJsonlExport(res, db) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson',
    'Content-Disposition': 'attachment; filename="orchestrator-events.jsonl"',
  });
  // Stream in batches — loading the whole events table into memory would
  // grow without bound over the server's lifetime. Honor backpressure: a
  // slow client must not make the response buffer the whole table, and a
  // disconnected client must not keep the loop (and its DB reads) running.
  const BATCH = 1000;
  let aborted = false;
  res.on('close', () => { aborted = true; });
  try {
    for (let offset = 0; !aborted; offset += BATCH) {
      const events = dbModule.listAllTaskEvents(db, { offset, limit: BATCH });
      for (const ev of events) {
        if (aborted) break;
        if (!res.write(JSON.stringify(ev) + '\n')) {
          // Wait for drain — or for the client to go away; on close the
          // 'drain' event may never fire, which would hang this promise.
          // Both temporary listeners are removed when either fires.
          await new Promise((resolve) => {
            const onDrain = () => { res.off('close', onClose); resolve(); };
            const onClose = () => { res.off('drain', onDrain); resolve(); };
            res.once('drain', onDrain);
            res.once('close', onClose);
          });
        }
      }
      if (events.length < BATCH) break; // last page; loop must terminate
    }
  } catch {
    aborted = true; // client went away mid-stream
  }
  res.end();
}

module.exports = {
  handleRequest,
  memoizeWithTtl,
  broadcastSse,
  closeSseClients,
};
