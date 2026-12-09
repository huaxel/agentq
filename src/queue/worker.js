#!/usr/bin/env node
'use strict';

/**
 * Orchestrator worker client — lightweight library for agents to
 * interact with the orchestrator REST API.
 *
 * Usage:
 *   const worker = new OrchestratorWorker('http://localhost:8090', 'my-agent');
 *   await worker.register();
 *   const task = await worker.claimNext();
 *   // ... do work ...
 *   await worker.complete(task.id, { status: 'succeeded', branch: 'main' },
 *     { claimToken: task.claim_token });
 */

const { URL } = require('node:url');

// The claim proof is issued once, in the successful claim response body, and is
// sent back in two different places. A result report carries it in this request
// header, because a report body is persisted as the task's result and copied
// into the server's audit event. A heartbeat carries it in its request JSON,
// one entry per held claim, next to that claim's task id and lease length. It
// never travels in a query string, which lands in access logs. Mirrored by the
// server in src/interfaces/http/routes.js (CLAIM_PROOF_HEADER); both sides move
// together.
const CLAIM_PROOF_HEADER = 'x-agentq-claim-token';

// The most claim entries one heartbeat may name: the server rejects a longer
// batch outright, which would leave every claim in it unrenewed. A worker
// holding more sends successive batches of at most this many.
const MAX_HEARTBEAT_CLAIMS = 32;

class OrchestratorWorker {
  constructor(baseUrl, workerId, options = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.workerId = workerId;
    this.heartbeatInterval = options.heartbeatInterval || 30000;
    this.authToken = options.authToken || process.env.AUTH_TOKEN || null;
    this.heartbeatTimer = null;
    // Active claims by task id: the proof the server issued for THIS claim and
    // the lease length it was taken with. Keyed per claim rather than kept as
    // one global lease so a worker running several tasks in parallel renews
    // each by its own duration.
    this.claims = new Map();
  }

  _headers() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`;
    return headers;
  }

  async _fetch(path, { method = 'GET', body, headers, redirect } = {}) {
    const url = `${this.baseUrl}${path}`;
    const res = await fetch(url, {
      method,
      headers: { ...this._headers(), ...(headers || {}) },
      body: body != null ? JSON.stringify(body) : undefined,
      // Only a caller that asks for a redirect policy gets one; everything else
      // keeps fetch's default.
      ...(redirect ? { redirect } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Orchestrator API error: ${res.status} ${text}`);
      err.status = res.status;
      err.body = text;
      throw err;
    }
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  /** Register or update this worker with the orchestrator. */
  async register({ name, executor, provider, model, capabilities } = {}) {
    return this._fetch('/api/workers', {
      method: 'POST',
      body: {
        id: this.workerId,
        name,
        executor,
        provider,
        model,
        capabilities,
      },
    });
  }

  /** Start periodic heartbeats. */
  startHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.heartbeatInterval);
  }

  /** Stop periodic heartbeats. */
  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** Send a heartbeat. */
  async heartbeat() {
    // Report each held claim with its own proof and the length it was claimed
    // with: the server renews exactly those, so a long claim (e.g. agentq's
    // 12.5 h) is not shrunk to a default on the first beat, and a peer's claim
    // is never renewed on the strength of this worker's name. An entry without
    // a proof is never sent — the server would reject the whole batch over it.
    const claims = [...this.claims]
      .filter(([, claim]) => typeof claim.claimToken === 'string' && claim.claimToken !== '')
      .map(([taskId, claim]) => ({
        task_id: taskId,
        claim_token: claim.claimToken,
        lease_minutes: claim.leaseMinutes,
      }));
    const batches = [];
    for (let i = 0; i < claims.length; i += MAX_HEARTBEAT_CLAIMS) {
      batches.push(claims.slice(i, i + MAX_HEARTBEAT_CLAIMS));
    }
    // With no held claim the beat is worker presence only.
    if (batches.length === 0) batches.push([]);
    // Each batch is awaited and caught on its own: a beat that fails (offline,
    // or a rejected entry) must not leave the claims in the batches behind it
    // unrenewed.
    for (const batch of batches) {
      try {
        await this._fetch(`/api/workers/${this.workerId}/heartbeat`, {
          method: 'POST',
          body: { claims: batch },
          // A batch carries each claim's proof in its JSON body, so a redirect
          // must fail the beat rather than resend those proofs to whatever
          // location the response names. Only a beat with no held claim — no
          // proof at all — keeps fetch's default.
          ...(batch.length ? { redirect: 'error' } : {}),
        });
      } catch { /* silent — worker may be offline */ }
    }
  }

  /** Claim the next available task. Returns null if none available.
   *  leaseMinutes bounds how long the claim is held before recoverExpiredTasks
   *  re-pends it; pass a value long enough to cover this worker's own
   *  execution model if it can't renew the lease via heartbeat mid-task
   *  (e.g. a blocking/synchronous executor that can't run the heartbeat
   *  timer while a job is in flight). */
  async claimNext({ kind, model, modelOverride, maxAttempts = 3, leaseMinutes } = {}) {
    const params = new URLSearchParams();
    if (kind) params.set('kind', kind);
    if (model) params.set('model', model);
    if (modelOverride) params.set('modelOverride', modelOverride);
    params.set('maxAttempts', String(maxAttempts));
    params.set('worker', this.workerId);
    if (leaseMinutes) params.set('leaseMinutes', String(leaseMinutes));
    // Claiming mutates the queue (the task goes running and the lease is
    // taken), so the endpoint is POST-only — a GET that claims is exactly what
    // a cross-site link could trigger. Filters stay in the query string and
    // the request is bodyless.
    // 204 (no task) is res.ok — _fetch returns null for its empty body
    // before any throw, so no special-case catch is needed here.
    const task = await this._fetch(`/api/tasks/next?${params}`, { method: 'POST' });
    if (!task) return null;
    // Only a claim that came back with its proof can be worked: that proof is
    // what fences the report and what renews the lease. A task row without one
    // is refused rather than tracked — an entry without a proof would make the
    // whole heartbeat batch invalid, and working it would be unfenced work.
    const claimToken = typeof task.claim_token === 'string' ? task.claim_token.trim() : '';
    if (!claimToken) {
      throw new Error(`Claim of task ${task.id} returned no claim_token: refusing to work a claim that cannot be renewed or reported.`);
    }
    // The entry records the lease this claim was taken with (the server's
    // default is 60 min when we didn't ask for one). A failed or empty claim
    // never disturbs another claim's entry.
    this.claims.set(task.id, { claimToken, leaseMinutes: leaseMinutes || 60 });
    return task;
  }

  /** Report task completion. The claim's proof is required: pass the
   *  `claim_token` the server issued with the claim that produced this result,
   *  e.g. `complete(task.id, result, { claimToken: task.claim_token })`. */
  async complete(taskId, result, { claimToken } = {}) {
    return this._report(taskId, { status: result.status || 'succeeded', ...result, worker: this.workerId }, claimToken);
  }

  /** Report task failure. Pass { retryable: false } for a deterministic/
   *  policy failure (e.g. a trust-gate refusal) that would fail identically
   *  on every retry, so the server skips straight to a terminal state. The
   *  claim's proof is required, exactly as for `complete`. */
  async fail(taskId, error, { retryable = true, claimToken } = {}) {
    return this._report(taskId, { status: 'failed', error: String(error), worker: this.workerId, retryable }, claimToken);
  }

  /**
   * Report the outcome of one claim, under that claim's proof.
   *
   * `claimToken` must be passed explicitly and must be the proof of the claim
   * that produced this outcome — the caller already holds it (a claim response
   * or a job object carries it). There is no fallback to the claim this worker
   * happens to track for the task id, and an explicit `null` is refused just
   * like an absent one: reporting under whatever claim the task id holds now is
   * exactly how an older job's result lands on a newer run.
   *
   * Tracking is released only after the server acknowledges a report under this
   * proof, and only if this worker's entry for the task still names it: a
   * rejected report leaves the live claim in place so heartbeats keep renewing
   * it, and a re-claim that happened while the report was in flight keeps its
   * own entry.
   */
  async _report(taskId, body, claimToken) {
    const proof = typeof claimToken === 'string' ? claimToken.trim() : '';
    if (!proof) {
      throw new Error(`No claim proof for task ${taskId}: pass the claim_token this run was claimed under.`);
    }
    const receipt = await this._fetch(`/api/tasks/${taskId}/result`, {
      method: 'POST',
      headers: { [CLAIM_PROOF_HEADER]: proof },
      // The proof rides in the header, so a redirect must not replay it (and
      // the outcome) at wherever a hop points; fail instead of following.
      redirect: 'error',
      body,
    });
    // Re-read the entry AFTER the acknowledgement: a re-claim may have replaced
    // it while the report was in flight, and the replacement is not ours to
    // drop.
    const current = this.claims.get(taskId);
    if (current && current.claimToken === proof) this.claims.delete(taskId);
    return receipt;
  }

  /** Approve a pending task. */
  async approveTask(taskId, approvedBy) {
    return this._fetch(`/api/tasks/${taskId}/approve`, {
      method: 'POST',
      body: { approved_by: approvedBy || this.workerId },
    });
  }

  /** Reject a pending task. */
  async rejectTask(taskId, reason) {
    return this._fetch(`/api/tasks/${taskId}/reject`, {
      method: 'POST',
      body: { rejected_by: this.workerId, reason: reason || null },
    });
  }

  /** List tasks awaiting approval. */
  async listPendingApprovals({ limit = 50 } = {}) {
    return this._fetch(`/api/tasks/pending-approvals?limit=${limit}`);
  }

  /** Get rate-limit utilization for a provider. */
  async getUtilization(provider, model) {
    const params = new URLSearchParams();
    if (provider) params.set('provider', provider);
    if (model) params.set('model', model);
    return this._fetch(`/api/utilization?${params}`);
  }

  /** Enqueue a new task (for agents that spawn subtasks). */
  async enqueue(task) {
    return this._fetch('/api/tasks', {
      method: 'POST',
      body: { ...task, source: this.workerId },
    });
  }

  /** Get task status. */
  async getTask(taskId) {
    return this._fetch(`/api/tasks/${taskId}`);
  }

  /** Drain loop — claim and process tasks until queue is empty. */
  async drain(processFn, { maxTasks = 0 } = {}) {
    let count = 0;
    while (true) {
      const task = await this.claimNext();
      if (!task) break;
      await processFn(task);
      count++;
      if (maxTasks && count >= maxTasks) break;
    }
    return count;
  }
}

module.exports = { OrchestratorWorker, CLAIM_PROOF_HEADER };
