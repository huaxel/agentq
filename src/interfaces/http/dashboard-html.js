'use strict';

// Self-contained HTML dashboard served at `/`. Extracted verbatim from the
// orchestrator request handler to keep the router readable; edit markup here.
module.exports = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orchestrator</title>
<style>
:root { --bg: #0f1117; --bg2: #1a1d27; --bg3: #242836; --fg: #e4e4e7; --fg2: #a1a1aa; --accent: #6366f1; --green: #22c55e; --yellow: #eab308; --red: #ef4444; --blue: #3b82f6; --purple: #a855f7; --border: #2d3142; }
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Inter', -apple-system, sans-serif; background: var(--bg); color: var(--fg); padding: 1.5rem; line-height: 1.5; }
h1 { font-size: 1.5rem; font-weight: 600; margin-bottom: 1rem; }
h2 { font-size: 1.1rem; font-weight: 500; margin-bottom: 0.75rem; color: var(--fg2); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
.card { background: var(--bg2); border: 1px solid var(--border); border-radius: 0.5rem; padding: 1rem; }
.card h3 { font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--fg2); margin-bottom: 0.5rem; }
.card .value { font-size: 1.75rem; font-weight: 600; }
.card .sub { font-size: 0.8rem; color: var(--fg2); margin-top: 0.25rem; }
.status-pending { color: var(--yellow); }
.status-running { color: var(--blue); }
.status-succeeded { color: var(--green); }
.status-failed { color: var(--red); }
table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
th, td { text-align: left; padding: 0.5rem; border-bottom: 1px solid var(--border); }
th { color: var(--fg2); font-weight: 500; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; }
.badge { display: inline-block; padding: 0.15rem 0.5rem; border-radius: 9999px; font-size: 0.75rem; font-weight: 500; }
.badge-pending { background: #1c1917; color: var(--yellow); }
.badge-running { background: #0c4a6e; color: var(--blue); }
.badge-succeeded { background: #052e16; color: var(--green); }
.badge-failed { background: #450a0a; color: var(--red); }
.actions { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
.btn { padding: 0.4rem 0.8rem; border-radius: 0.375rem; border: 1px solid var(--border); background: var(--bg3); color: var(--fg); cursor: pointer; font-size: 0.85rem; }
.btn:hover { background: var(--border); }
.btn-accent { background: var(--accent); border-color: var(--accent); }
.btn-accent:hover { opacity: 0.9; }
.spinner { display: inline-block; width: 12px; height: 12px; border: 2px solid var(--border); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.6s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.auto-refresh { display: flex; align-items: center; gap: 0.5rem; font-size: 0.8rem; color: var(--fg2); }
#sseIndicator { width: 8px; height: 8px; border: 2px solid var(--border); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.6s linear infinite; }
#lastUpdate { font-size: 0.75rem; color: var(--fg2); }
.form-card { background: var(--bg2); border: 1px solid var(--border); border-radius: 0.5rem; padding: 1rem; margin-bottom: 1rem; }
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; margin-top: 0.75rem; }
.form-grid label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.8rem; color: var(--fg2); }
.form-grid input, .form-grid select, .form-grid textarea { background: var(--bg3); border: 1px solid var(--border); border-radius: 0.375rem; padding: 0.4rem 0.5rem; color: var(--fg); font: inherit; }
.form-grid .full { grid-column: 1 / -1; }
.form-actions { grid-column: 1 / -1; display: flex; gap: 0.5rem; }
.row-actions { display: flex; gap: 0.4rem; white-space: nowrap; }
.btn-approve { background: var(--green); border-color: var(--green); color: #052e16; }
.btn-approve:hover { opacity: 0.85; }
.btn-reject { background: var(--red); border-color: var(--red); color: #450a0a; }
.btn-reject:hover { opacity: 0.85; }
</style>
</head>
<body>
<h1>Orchestrator</h1>

<div class="grid" id="stats"></div>
<div class="grid" id="rateLimits"></div>
<div id="approvals"></div>
<section class="form-card">
  <h2>Outcome reviews</h2>
  <button type="button" class="btn" id="loadReviewInbox" onclick="loadReviewInbox(this)">Load review inbox</button>
  <span id="reviewInboxStatus" role="status"></span>
  <ol id="reviewInboxList" style="padding-left:1.5rem"></ol>
</section>

<div class="actions">
  <button class="btn btn-accent" onclick="toggleCreateForm()">+ New Task</button>
  <button class="btn" onclick="pruneTasks()" style="font-size:0.8rem">Prune Old Tasks</button>
  <button class="btn" onclick="exportTasks('csv')" style="font-size:0.8rem">Export CSV</button>
  <button class="btn" onclick="exportTasks('jsonl')" style="font-size:0.8rem">Export JSONL</button>
  <span id="bulkActions" style="display:none;margin-left:0.5rem">
    <button class="btn btn-approve" onclick="bulkApprove()" style="font-size:0.8rem">Approve Selected</button>
    <button class="btn btn-reject" onclick="bulkReject()" style="font-size:0.8rem">Reject Selected</button>
    <button class="btn" onclick="bulkDelete()" style="font-size:0.8rem;color:var(--red)">Delete Selected</button>
  </span>
  <span id="selectionCount" style="font-size:0.8rem;color:var(--fg2);margin-left:0.5rem"></span>
</div>
<div id="createForm" class="form-card" style="display:none">
  <h3>New Task</h3>
  <form onsubmit="return submitCreateTask(event)">
    <div class="form-grid">
      <label>Repo path<input name="repo" placeholder="/home/you/projects/myrepo"></label>
      <label>Issue #<input name="issue_num" type="number" min="1"></label>
      <label>Base branch<input name="base_branch" placeholder="main"></label>
      <label>Model<input name="model" placeholder="auto"></label>
      <label>Trust level
        <select name="trust_level">
          <option value="agent">agent (default — worker still needs --sandbox/--allow-untrusted to run it)</option>
          <option value="trusted_agent">trusted_agent (worker can execute it bare)</option>
          <option value="untrusted">untrusted (requires human approval before it's even claimable)</option>
        </select>
      </label>
      <label class="full">Prompt (non-issue jobs)<textarea name="prompt" rows="3" placeholder="What should the agent do? Leave blank for an issue: GitHub text is captured when enqueued."></textarea></label>
      <div class="form-actions">
        <button type="submit" class="btn btn-accent">Create</button>
        <button type="button" class="btn" onclick="toggleCreateForm()">Cancel</button>
      </div>
    </div>
  </form>
</div>

<h2>Recent Tasks</h2>
<div class="actions">
  <button class="btn" onclick="filterTasks('all')">All</button>
  <button class="btn" onclick="filterTasks('pending')">Pending</button>
  <button class="btn" onclick="filterTasks('running')">Running</button>
  <button class="btn" onclick="filterTasks('succeeded')">Succeeded</button>
  <button class="btn" onclick="filterTasks('failed')">Failed</button>
  <span class="auto-refresh"><span id="sseIndicator" class="spinner"></span> <span id="sseStatus">Connecting...</span> <span id="lastUpdate"></span></span>
</div>
<table><thead><tr><th><input type="checkbox" id="selectAll" onchange="toggleSelectAll(this)"></th><th>Status</th><th>Kind</th><th>Model</th><th>Pri</th><th>Deps</th><th>Task</th><th>Created</th><th>Completed</th></tr></thead>
<tbody id="taskTable"></tbody></table>

<div id="taskDetail" class="form-card" style="display:none">
  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem">
    <h3 id="detailTitle">Task Detail</h3>
    <button class="btn" onclick="closeDetail()">Close</button>
  </div>
  <div id="detailBody"></div>
</div>

<script>
let currentFilter = 'all';

function esc(s) {
  return typeof s === 'string'
    ? s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')
    : String(s ?? '');
}
function escClass(s) {
  // CSS class fragment: strip everything outside the safe identifier set so
  // a hostile status value can never break out of the class attribute.
  return String(s ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
}
function safeHref(value) {
  const raw = String(value || '').trim();
  try {
    const url = new URL(raw, window.location.origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '#';
    return esc(url.href);
  } catch { return '#'; }
}

// When AUTH_TOKEN is set server-side, every /api/* call below needs it too —
// there's no login form, so ask once (not once per parallel request) the first
// time a call comes back 401. The token lives in this page's memory only: it is
// never written to storage and never put in a URL, so a reload asks again,
// which is also the only way to replace a token the server now refuses.
let authToken = '';
let pendingAuthPrompt = null;
let authPromptDismissed = false;

// Older builds kept the token in localStorage. Drop the key without reading
// it: whatever is there is a live credential from a past page, and nothing
// here should reuse it. Storage can also be denied outright (private windows,
// blocked cookies) and must not take the dashboard down with it.
try { localStorage.removeItem('orchestratorToken'); } catch { /* storage unavailable */ }

function promptForToken() {
  if (authPromptDismissed) return Promise.resolve();
  if (!pendingAuthPrompt) {
    pendingAuthPrompt = Promise.resolve().then(() => {
      const entered = prompt('This orchestrator requires an auth token (AUTH_TOKEN). Enter it:');
      pendingAuthPrompt = null;
      if (entered) authToken = entered;
      // A cancelled prompt or an empty answer is a decision, not something to
      // ask again on the next poll: without this the page prompts forever.
      else authPromptDismissed = true;
    });
  }
  return pendingAuthPrompt;
}

function authHeaders(extra) {
  return { ...(extra || {}), ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) };
}

async function authFetch(url, opts = {}) {
  // The credential this request actually carries, captured before it goes out.
  // Five reads start together; one of them can be refused while a sibling has
  // already asked for the token and retried with it. Comparing against the
  // token that is known *now* would read that late 401 as a refusal of a
  // credential this request never sent, drop the response and leave the page
  // half rendered. Only a 401 to a request that carried a token is a refusal.
  const sentToken = authToken;
  const res = await fetch(url, { ...opts, headers: authHeaders(opts.headers) });
  if (res.status !== 401 || sentToken) return res;
  // No credential went out, so this asks for one — unless a sibling already
  // did, in which case the token it obtained is used as is, without a second
  // prompt (and without waiting on a prompt that is already settled).
  if (!authToken) {
    if (authPromptDismissed) return res;
    await promptForToken();
    if (!authToken) return res;
  }
  return fetch(url, { ...opts, headers: authHeaders(opts.headers) });
}

async function postJson(url, body) {
  const res = await authFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    alert('Request failed (' + res.status + '): ' + text);
    throw new Error(text);
  }
  return res.json().catch(() => ({}));
}

// Attribution for approve/reject — no login system here, just remember a name
// once. A name is not a credential, so keeping it across reloads is fine;
// storage may still be denied, and then it simply lives in memory.
let operatorName = '';
try { operatorName = localStorage.getItem('orchestratorOperator') || ''; } catch { /* storage unavailable */ }
function getOperatorName() {
  if (!operatorName) {
    operatorName = (prompt('Your name (for approve/reject attribution):') || '').trim() || 'admin';
    try { localStorage.setItem('orchestratorOperator', operatorName); } catch { /* storage unavailable */ }
  }
  return operatorName;
}

async function approveTask(id) {
  try {
    await postJson('/api/tasks/' + encodeURIComponent(id) + '/approve', { approved_by: getOperatorName() });
    fetchData();
  } catch { /* postJson already alerted */ }
}

async function rejectTask(id) {
  const reason = prompt('Reason for rejecting (optional):');
  if (reason === null) return; // cancelled
  try {
    await postJson('/api/tasks/' + encodeURIComponent(id) + '/reject', { rejected_by: getOperatorName(), reason: reason || null });
    fetchData();
  } catch { /* postJson already alerted */ }
}

function toggleCreateForm() {
  const el = document.getElementById('createForm');
  el.style.display = el.style.display === 'none' ? '' : 'none';
}

async function submitCreateTask(event) {
  event.preventDefault();
  const fd = new FormData(event.target);
  const issueNum = fd.get('issue_num') ? Number(fd.get('issue_num')) : undefined;
  const prompt = String(fd.get('prompt') || '');
  if (!issueNum && !prompt.trim()) {
    alert('Enter a prompt or a GitHub issue number.');
    return false;
  }
  if (issueNum && prompt.trim()) {
    alert('For an issue job, put requirements in the GitHub issue and leave Prompt blank. Its text is captured when enqueued.');
    return false;
  }
  const body = {
    kind: issueNum ? 'github_issue' : 'prompt',
    repo: fd.get('repo') || undefined,
    issue_num: issueNum,
    base_branch: fd.get('base_branch') || undefined,
    model: fd.get('model') || undefined,
    trust_level: fd.get('trust_level') || undefined,
    prompt: issueNum ? undefined : prompt,
  };
  try {
    await postJson('/api/tasks', body);
    event.target.reset();
    toggleCreateForm();
    fetchData();
  } catch { /* postJson already alerted */ }
  return false;
}

async function fetchData() {
  const [tasksRes, workersRes, usageRes, rateRes, utilRes] = await Promise.all([
    authFetch('/api/tasks?limit=50'),
    authFetch('/api/workers'),
    authFetch('/api/usage?days=7'),
    authFetch('/api/rate-limits'),
    authFetch('/api/utilization'),
  ]);
  // A 401 (no token yet, or a cancelled prompt) and an outage answer with an
  // error body; rendering it would fill the cards with "undefined" while the
  // live indicator already reports the problem.
  if (!tasksRes.ok || !workersRes.ok || !usageRes.ok) return;
  const tasks = await tasksRes.json();
  const workers = await workersRes.json();
  const usage = await usageRes.json();
  const rateLimits = rateRes.ok ? await rateRes.json() : [];
  const utilization = utilRes.ok ? await utilRes.json() : [];
  renderStats(tasks, workers, usage);
  renderTasks(tasks);
  renderRateLimits(rateLimits, utilization);
  renderApprovals(tasks);
}

async function loadReviewInbox(button) {
  const list = document.getElementById('reviewInboxList');
  const status = document.getElementById('reviewInboxStatus');
  button.disabled = true;
  list.replaceChildren();
  status.textContent = 'Loading…';
  try {
    const res = await authFetch('/api/reviews/inbox?limit=20');
    if (!res.ok) throw new Error('Inbox unavailable');
    const tasks = await res.json();
    for (const task of tasks) {
      const item = document.createElement('li');
      const inspect = document.createElement('button');
      inspect.type = 'button';
      inspect.className = 'btn';
      inspect.textContent = 'Inspect ' + task.id.slice(0, 8);
      inspect.onclick = () => showTaskDetail(task.id);
      item.append(inspect, '  ' + task.status + '  ' + (task.repo || '(no repo)') + '  ' + (task.finished_at || ''));
      list.append(item);
    }
    status.textContent = tasks.length ? 'Showing ' + tasks.length + ' (oldest first, up to 20).' : 'No finished tasks awaiting review.';
  } catch {
    list.replaceChildren();
    status.textContent = 'Could not load the review inbox. Try again.';
  } finally {
    button.disabled = false;
    button.textContent = 'Refresh review inbox';
  }
}

function filterTasks(status) {
  currentFilter = status;
  fetchData();
}

// A completion report is worker-supplied data, not a verdict. Return plain
// text for textContent; never interpolate summaries, paths or commands as HTML.
function completionText(raw) {
  if (raw == null) return 'No completion report recorded.';
  let r;
  try { r = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { r = null; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return 'Completion report is unreadable.';
  const lines = [];
  const field = (label, value) => {
    if (typeof value !== 'string' || !value) return;
    lines.push(label + ': ' + (value.length > 2000 ? value.slice(0, 2000) + '…' : value));
  };
  field('Worker summary', r.summary);
  if (Number.isSafeInteger(r.exit)) lines.push('Executor exit: ' + r.exit);
  const verified = r.verified === 1 || r.verified === true ? 'yes'
    : r.verified === 0 || r.verified === false ? 'no' : 'not recorded';
  lines.push('Reported verified: ' + verified);
  if (r.verification && typeof r.verification === 'object') {
    field('Verification command', r.verification.command);
    if (Number.isSafeInteger(r.verification.exit_code)) lines.push('Verification exit: ' + r.verification.exit_code);
    const unchanged = r.verification.artifact_unchanged;
    lines.push('Artifact unchanged during verification: ' + (unchanged === true ? 'yes' : unchanged === false ? 'no' : 'unknown'));
  }
  field('Branch', r.branch);
  field('Worktree', r.worktree);
  field('Log path', r.log);
  return lines.join('\\n');
}

async function showTaskDetail(id) {
  try {
    const res = await authFetch('/api/tasks/' + encodeURIComponent(id));
    if (!res.ok) throw new Error('Task lookup returned HTTP ' + res.status);
    const data = await res.json();
    const delBtn = ['succeeded','failed','unverified','rejected'].includes(data.status)
      ? \` <button class="btn" style="font-size:0.7rem;padding:0.2rem 0.5rem;color:var(--red)" data-id="\${esc(id)}" onclick="deleteTask(this.dataset.id)">Delete</button>\`
      : '';
    // Fetch Jules session info if this task has one
    let julesHtml = '';
    try {
      const julesRes = await authFetch('/api/jules-sessions?limit=100');
      if (julesRes.ok) {
        const allSessions = await julesRes.json();
        const js = allSessions.find(s => s.task_id === id);
        if (js) {
          const stateColor = js.state === 'COMPLETED' || js.state === 'SUCCEEDED' ? 'var(--green)'
            : js.state === 'FAILED' || js.state === 'CANCELLED' ? 'var(--red)'
            : 'var(--accent)';
          julesHtml = \`<div style="background:var(--bg3);border:1px solid \${stateColor};border-radius:0.5rem;padding:0.75rem;margin-bottom:1rem">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.5rem">
              <span style="font-weight:600;color:var(--fg)">🤖 Jules Session</span>
              <span class="badge" style="background:\${stateColor};color:var(--bg)">\${esc(js.state)}</span>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.5rem;font-size:0.8rem">
              <div><span style="color:var(--fg2)">Phase:</span> \${esc(js.phase || '-')}</div>
              <div><span style="color:var(--fg2)">Activities:</span> \${js.activity_count || 0}</div>
              \${js.pr_url ? \`<div style="grid-column:span 2"><span style="color:var(--fg2)">PR:</span> <a href="\${safeHref(js.pr_url)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">\${esc(js.pr_url)}</a></div>\` : ''}
              \${js.last_activity ? \`<div style="grid-column:span 2"><span style="color:var(--fg2)">Last:</span> \${esc(js.last_activity)}</div>\` : ''}
            </div>
          </div>\`;
        }
      }
    } catch { /* Jules sessions endpoint not available */ }

    const events = (data.events || []).map(e => {
      const ts = new Date(e.created_at).toLocaleTimeString();
      let payload = {};
      try { payload = e.payload ? JSON.parse(e.payload) : {}; } catch { payload = { error: 'invalid event payload' }; }
      const detail = JSON.stringify(payload).slice(0, 200);
      return \`<tr><td style="white-space:nowrap">\${ts}</td><td><span class="badge badge-\${e.event === 'completed' ? 'succeeded' : e.event === 'failed' ? 'failed' : e.event === 'claimed' ? 'running' : 'pending'}">\${esc(e.event)}</span></td><td style="font-size:0.75rem;color:var(--fg2)">\${esc(detail)}</td></tr>\`;
    }).join('');
    const body = \`
      \${julesHtml}
      <div class="grid" style="grid-template-columns:1fr 1fr;gap:0.75rem;margin-bottom:1rem">
        <div><span style="color:var(--fg2)">Status:</span> <span class="badge badge-\${escClass(data.status)}">\${esc(data.status)}</span></div>
        <div><span style="color:var(--fg2)">Model:</span> \${esc(data.model || '-')}</div>
        <div><span style="color:var(--fg2)">Claimed by:</span> \${esc(data.claimed_by || '-')}</div>
        <div><span style="color:var(--fg2)">Attempts:</span> \${data.attempts || 0} / \${data.max_attempts || 3}</div>
        <div><span style="color:var(--fg2)">Trust:</span> \${esc(data.trust_level || 'agent')}</div>
        <div><span style="color:var(--fg2)">Approved:</span> \${data.approved_by ? esc(data.approved_by) : 'no'}</div>
      </div>
      \${data.prompt ? \`<div style="margin-bottom:1rem"><span style="color:var(--fg2)">Prompt:</span><div style="background:var(--bg3);padding:0.5rem;border-radius:0.375rem;margin-top:0.25rem;font-size:0.8rem;white-space:pre-wrap;max-height:200px;overflow:auto">\${esc(data.prompt)}</div></div>\` : ''}
      <h4>Last recorded completion</h4>
      <pre id="completionEvidence" style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:18rem;overflow:auto;margin-bottom:1rem"></pre>
      \${data.review_offer ? \`<form id="outcomeForm" class="form-card">
        <p>Review for \${esc(data.review_offer.model)} at \${esc(data.review_offer.tier)} tier</p>
        <label for="reviewVerdict">Verdict</label> <select id="reviewVerdict" name="verdict" required><option value="">Choose a verdict</option>
          <option value="accepted">Accepted</option><option value="accepted-with-fixes">Accepted with fixes</option>
          <option value="rejected">Rejected</option></select>
        <label>Note (optional) <input name="note" maxlength="2000"></label>
        <button class="btn" type="submit">Record verdict</button>
      </form>\` : ''}
      <h4 style="color:var(--fg2);margin-bottom:0.5rem">Event Log</h4>
      <table style="font-size:0.8rem">
        <thead><tr><th>Time</th><th>Event</th><th>Details</th></tr></thead>
        <tbody>\${events || '<tr><td colspan="3" style="color:var(--fg2)">No events</td></tr>'}</tbody>
      </table>
    \`;
    document.getElementById('detailTitle').innerHTML = 'Task ' + esc(id.slice(0, 8)) + delBtn;
    document.getElementById('detailBody').innerHTML = body;
    document.getElementById('completionEvidence').textContent = completionText(data.result);
    const form = document.getElementById('outcomeForm');
    if (form) form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector('button');
      if (button.disabled) return;
      button.disabled = true;
      try {
        await postJson('/api/tasks/' + encodeURIComponent(id) + '/review', {
          revision: data.review_offer.revision, verdict: form.elements.verdict.value, note: form.elements.note.value,
        });
        form.textContent = 'Verdict recorded.';
        await loadReviewInbox(document.getElementById('loadReviewInbox'));
      } catch {
        button.disabled = false;
        button.textContent = 'Not confirmed. Inspect again before retrying.';
      }
    };
    document.getElementById('taskDetail').style.display = 'block';
    document.getElementById('taskDetail').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    alert('Failed to load task detail: ' + e.message);
  }
}

function closeDetail() {
  document.getElementById('taskDetail').style.display = 'none';
}

async function deleteTask(id) {
  if (!confirm('Delete this task permanently?')) return;
  try {
    const res = await authFetch('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert('Delete failed: ' + (err.error || res.statusText));
    }
    closeDetail();
    fetchData();
  } catch (e) {
    alert('Delete failed: ' + e.message);
  }
}

async function pruneTasks() {
  if (!confirm('Prune all completed tasks older than 30 days?')) return;
  try {
    const res = await authFetch('/api/tasks/prune', { method: 'POST' });
    const data = await res.json();
    alert('Pruned ' + data.pruned + ' task(s)');
    fetchData();
  } catch (e) {
    alert('Prune failed: ' + e.message);
  }
}

// --- Live updates ---
// The stream used to be an EventSource, which cannot send an Authorization
// header and therefore carried the token in the query string (?token=...),
// where it lands in access logs, history and Referer. It is a same-origin
// fetch now, read as a stream and framed here.

// The server's event names, and nothing else: a comment, the keep-alive, or an
// event a newer server adds is parsed and ignored.
const LIVE_EVENT_NAMES = new Set([
  'task-created', 'task-claimed', 'task-completed', 'task-approved',
  'task-rejected', 'tasks-pruned', 'task-deleted', 'task-updated',
  'tasks-bulk-updated', 'worker-updated', 'tasks-recovered',
  'jules-state-change', 'jules-progress', 'jules-activity',
  'jules-session-created', 'jules-complete',
]);

const LIVE_RETRY_MIN_MS = 1000;
const LIVE_RETRY_MAX_MS = 30000;
// The only bytes this page will hold for a frame. Server-sent payloads are
// larger than this on purpose — a task's event carries its whole body — which
// is exactly why none of it is kept: the reader uses the line to notice an
// event arrived and drops the content.
const LIVE_MAX_LINE_BYTES = 64 * 1024;
const LIVE_MAX_EVENT_NAME_BYTES = 64;

let liveController = null;   // the one open connection
let liveRetryTimer = null;   // the one pending reconnect
let liveRetries = 0;
let liveStopped = false;
let liveOpened = false;
// Bumped whenever the page tears the stream down or opens it again. A
// connectLiveEvents() call that is parked on an await (the fetch, the token
// prompt) compares this afterwards and drops its result instead of applying it
// to a connection that has since been replaced — otherwise a 401 for the old
// page's request would mark the restored page's fresh connection refused.
let liveEpoch = 0;
let pollTimer = null;
let fallbackTimer = null;

function setLiveStatus(text, color) {
  const indicator = document.getElementById('sseIndicator');
  const statusEl = document.getElementById('sseStatus');
  if (indicator) indicator.style.borderTopColor = color;
  if (statusEl) statusEl.textContent = text;
}

// Frames as the server writes them — 'event:' and 'data:' lines, a blank line
// ending the frame — but read from arbitrarily split chunks: a frame broken
// across two reads, or the LF of a CRLF pair arriving in the next one, still
// parses. Only complete frames are dispatched. Comments, 'retry:' and 'id:'
// carry nothing this page uses, and a frame with no 'data:' line (the
// keep-alive) dispatches nothing at all.
//
// The page never reads a payload, so nothing but the event name and one flag
// is kept: data values are dropped as they arrive instead of accumulated, and a
// line longer than LIVE_MAX_LINE_BYTES stops being buffered. A task's payload
// is bigger than that on purpose, so an over-long line is not treated as a
// fault: a 'data' line is still recognized from the bytes kept before the cap,
// the frame still ends on its blank line, and the refresh happens — only the
// bytes are gone. Holding them instead would either grow without bound or
// force the connection down and the update missed.
function createFrameReader(onFrame) {
  let line = '';            // buffered prefix of the line being read
  let truncated = false;    // ...rest of it discarded, too long to keep
  let afterCr = false;
  let name = '';
  let hasData = false;

  function reset() { name = ''; hasData = false; }

  function endFrame() {
    // No 'data:' line means the keep-alive, which dispatches nothing.
    if (hasData) onFrame(name || 'message');
    reset();
  }

  function readLine(text, tooLong) {
    // A truncated line always has content, so a blank line still ends a frame.
    if (text === '') { endFrame(); return; }
    if (text[0] === ':') return;              // comment or keep-alive banner
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    if (field === 'data') { hasData = true; return; }   // content never used
    if (field !== 'event' || tooLong) return;           // 'id', 'retry', junk
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value[0] === ' ') value = value.slice(1);
    // Bounded: a name too long for any real event can never match the known
    // set, so it is dropped rather than kept as state of its own.
    name = value.length <= LIVE_MAX_EVENT_NAME_BYTES ? value : '';
  }

  // Append at most what fits. Past that the tail is discarded unbuffered and
  // the line is remembered as truncated, so a peer that never sends a newline
  // costs this page nothing more than one capped buffer.
  function append(text) {
    if (text === '' || truncated) return;
    const room = LIVE_MAX_LINE_BYTES - line.length;
    if (text.length <= room) { line += text; return; }
    line += text.slice(0, room);
    truncated = true;
  }

  return function write(chunk) {
    if (!chunk) return;
    if (afterCr) {
      afterCr = false;
      if (chunk[0] === '\\n') chunk = chunk.slice(1);
    }
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (ch !== '\\n' && ch !== '\\r') continue;
      // Every line goes through append(), including one that ends inside this
      // chunk: a cap that only guarded the leftover tail was no cap at all.
      append(chunk.slice(start, i));
      const text = line;
      const tooLong = truncated;
      line = '';
      truncated = false;
      if (ch === '\\r') {
        if (i + 1 < chunk.length) { if (chunk[i + 1] === '\\n') i++; }
        else afterCr = true;
      }
      start = i + 1;
      readLine(text, tooLong);
    }
    if (start < chunk.length) append(chunk.slice(start));
  };
}

function scheduleLiveReconnect() {
  if (liveStopped || liveRetryTimer) return;
  const delay = Math.min(LIVE_RETRY_MAX_MS, LIVE_RETRY_MIN_MS * Math.pow(2, liveRetries));
  liveRetries = Math.min(liveRetries + 1, 16);
  liveRetryTimer = setTimeout(() => { liveRetryTimer = null; connectLiveEvents(); }, delay);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

function stopLiveUpdates() {
  liveEpoch++;
  liveStopped = true;
  if (liveRetryTimer) { clearTimeout(liveRetryTimer); liveRetryTimer = null; }
  if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
  stopPolling();
  const controller = liveController;
  liveController = null;
  if (controller) controller.abort();
}

function startLiveUpdates() {
  liveEpoch++;
  liveStopped = false;
  connectLiveEvents();
}

async function connectLiveEvents() {
  if (liveStopped || liveController) return;
  const epoch = liveEpoch;
  const controller = new AbortController();
  liveController = controller;
  const release = () => { if (liveController === controller) liveController = null; };
  // True only while this attempt is still the page's current one.
  const current = () => epoch === liveEpoch && !liveStopped;
  setLiveStatus('Connecting...', 'var(--accent)');

  // The credential this attempt carries. A sibling read can obtain the token
  // while this request is in flight; a 401 to a request that went out without
  // one asks for a token, it does not refuse the one now in memory.
  const sentToken = authToken;
  let res;
  try {
    res = await fetch('/api/events', {
      headers: authHeaders(),
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch {
    release();
    if (!current() || controller.signal.aborted) return; // teardown, not a fault
    setLiveStatus('Disconnected — reconnecting...', 'var(--red)');
    scheduleLiveReconnect();
    return;
  }
  // The page may have gone away while that request was in flight.
  if (!current()) { release(); return; }

  if (res.status === 401) {
    release();
    // One prompt per page load. A cancelled answer, or a 401 to a request that
    // did carry the token, stops here and asks for a reload rather than
    // reconnecting into the same 401 forever.
    if (sentToken) {
      setLiveStatus('Authentication required — reload to enter a token', 'var(--red)');
      liveStopped = true;
      return;
    }
    if (!authToken) {
      if (authPromptDismissed) {
        setLiveStatus('Authentication required — reload to enter a token', 'var(--red)');
        liveStopped = true;
        return;
      }
      await promptForToken();
      if (!current()) return;
      if (!authToken) {
        setLiveStatus('Authentication required — reload to enter a token', 'var(--red)');
        liveStopped = true;
        return;
      }
    }
    // A token is in hand, whether this attempt asked for it or a sibling read
    // did: open the stream again with it.
    liveRetries = 0;
    connectLiveEvents();
    return;
  }

  if (!res.ok || !res.body) {
    release();
    setLiveStatus('Disconnected — reconnecting...', 'var(--red)');
    scheduleLiveReconnect();
    return;
  }

  liveOpened = true;
  stopPolling();
  setLiveStatus('Live', 'var(--green)');
  const stamp = document.getElementById('lastUpdate');
  if (stamp) stamp.textContent = '— ' + new Date().toLocaleTimeString();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const write = createFrameReader((name) => {
    // A complete frame proves this stream is delivering, so the next drop
    // starts its wait over. Without that a server that accepts and immediately
    // closes would keep reconnecting at the first step forever.
    liveRetries = 0;
    if (LIVE_EVENT_NAMES.has(name)) fetchData();
  });
  let broken = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      write(decoder.decode(value, { stream: true }));
    }
  } catch {
    broken = true;
  }
  // A failed read leaves the body unread, so close it rather than reconnecting
  // on top of a stream nobody is draining.
  const tornDown = controller.signal.aborted;
  if (broken && !tornDown) { try { controller.abort(); } catch { /* already gone */ } }
  release();
  if (tornDown || !current()) return;
  // EOF (a server restart, a proxy timeout) and a failed read mean the same
  // thing to this page: reconnect, backing off so a peer that closes
  // immediately cannot be hammered.
  setLiveStatus(broken ? 'Disconnected — reconnecting...' : 'Reconnecting...', 'var(--red)');
  scheduleLiveReconnect();
}

// A page on its way out — closed, navigated away, or frozen into the
// back/forward cache — must not leave a socket or a pending timer behind.
// 'pagehide' covers all three; a bfcache page comes back with
// 'pageshow.persisted', and only then is the stream reopened.
window.addEventListener('pagehide', stopLiveUpdates);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) { liveOpened = false; startLiveUpdates(); fetchData(); }
});

function renderStats(tasks, workers, usage) {
  const counts = { pending: 0, running: 0, succeeded: 0, failed: 0 };
  for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;
  const total = tasks.length;
  document.getElementById('stats').innerHTML = \`
    <div class="card"><h3>Pending</h3><div class="value status-pending">\${counts.pending}</div></div>
    <div class="card"><h3>Running</h3><div class="value status-running">\${counts.running}</div></div>
    <div class="card"><h3>Succeeded</h3><div class="value status-succeeded">\${counts.succeeded}</div><div class="sub">of \${total} total</div></div>
    <div class="card"><h3>Failed</h3><div class="value status-failed">\${counts.failed}</div></div>
    <div class="card"><h3>Active Workers</h3><div class="value">\${workers.length}</div></div>
    <div class="card"><h3>Total Cost (7d)</h3><div class="value">$\${(usage?.total_cost || 0).toFixed(4)}</div><div class="sub">\${(usage?.total_input||0).toLocaleString()} in / \${(usage?.total_output||0).toLocaleString()} out tokens</div></div>
  \`;
}

function renderRateLimits(rls, utilization) {
  if (!rls.length) { document.getElementById('rateLimits').innerHTML = ''; return; }
  let html = '';
  for (const rl of rls) {
    const util = (utilization || []).find(u => u.provider === rl.provider && u.metric === rl.metric);
    const pct = util ? esc(util.utilization) + '%' : '';
    const color = util && util.utilization >= 90 ? 'color:var(--red)' : util && util.utilization >= 70 ? 'color:var(--yellow)' : '';
    html += \`<div class="card"><h3>\${esc(rl.provider)} · \${esc(rl.metric)}</h3>
      <div class="value" style="\${color}">\${esc(rl.limit_val)}<span style="font-size:0.8em;color:var(--fg2)">/\${esc(rl.metric === 'rpm' ? 'min' : 'concurrent')}</span></div>
      \${util ? \`<div class="sub">\${pct} used · \${esc(util.remaining)} remaining</div>\` : ''}
      \${rl.model ? \`<div class="sub">Model: \${esc(rl.model)}</div>\` : ''}
    </div>\`;
  }
  document.getElementById('rateLimits').innerHTML = html;
}

function renderApprovals(tasks) {
  const pendingApproval = tasks.filter(t => t.approval_required && !t.approved_by);
  if (!pendingApproval.length) { document.getElementById('approvals').innerHTML = ''; return; }
  const html = \`<div class="card" style="border-color:var(--yellow)">
    <h3 style="color:var(--yellow)">⏳ Pending Approval (\${pendingApproval.length})</h3>
    <table style="font-size:0.8rem;margin-top:0.5rem">
      <thead><tr><th>Task</th><th>Kind</th><th>Model</th><th></th></tr></thead>
      <tbody>\${pendingApproval.slice(0, 10).map(t => {
        const title = t.prompt ? esc(t.prompt).slice(0, 50) : esc(t.kind);
        const id = esc(t.id);
        return \`<tr><td>\${title}</td><td>\${esc(t.kind)}</td><td>\${esc(t.model || '-')}</td>
          <td class="row-actions">
            <button class="btn btn-approve" data-id="\${id}" onclick="approveTask(this.dataset.id)">Approve</button>
            <button class="btn btn-reject" data-id="\${id}" onclick="rejectTask(this.dataset.id)">Reject</button>
          </td></tr>\`;
      }).join('')}</tbody>
    </table>
  </div>\`;
  document.getElementById('approvals').innerHTML = html;
}

function renderTasks(tasks) {
  const filtered = currentFilter === 'all' ? tasks : tasks.filter(t => t.status === currentFilter);
  const tbody = document.getElementById('taskTable');
  selectedIds = new Set();
  updateBulkUI();
  if (!filtered.length) { tbody.innerHTML = '<tr><td colspan="9" style="color:var(--fg2);padding:2rem;text-align:center">No tasks</td></tr>'; return; }
  tbody.innerHTML = filtered.map(t => {
    const title = t.prompt ? esc(t.prompt).slice(0, 80) : esc(t.kind);
    const badgeClass = 'badge badge-' + escClass(t.status);
    const time = t.created_at ? new Date(t.created_at).toLocaleTimeString() : '-';
    const completed = t.finished_at ? new Date(t.finished_at).toLocaleTimeString() : '-';
    const pri = t.priority || 0;
    const deps = t.depends_on;
    const depsHtml = deps && deps.length
      ? \`<span style="font-size:0.7rem;color:var(--accent)" title="Depends on: \${esc(deps.join(', '))}">🔗 \${deps.length}</span>\`
      : '-';
    return \`<tr>
      <td><input type="checkbox" class="task-check" data-id="\${esc(t.id)}" onchange="toggleTaskSelect(this)"></td>
      <td style="cursor:pointer" data-id="\${esc(t.id)}" onclick="showTaskDetail(this.dataset.id)"><span class="badge \${badgeClass}">\${esc(t.status)}</span></td>
      <td style="cursor:pointer" data-id="\${esc(t.id)}" onclick="showTaskDetail(this.dataset.id)">\${esc(t.kind)}</td>
      <td style="cursor:pointer" data-id="\${esc(t.id)}" onclick="showTaskDetail(this.dataset.id)">\${esc(t.model || '-')}</td>
      <td><input type="number" value="\${esc(pri)}" style="width:40px;background:var(--bg3);border:1px solid var(--border);border-radius:0.25rem;padding:0.15rem 0.3rem;color:var(--fg);font-size:0.8rem" data-id="\${esc(t.id)}" onchange="updatePriority(this.dataset.id, this.value)"></td>
      <td style="cursor:pointer;text-align:center" data-id="\${esc(t.id)}" onclick="showTaskDetail(this.dataset.id)">\${depsHtml}</td>
      <td style="cursor:pointer" data-id="\${esc(t.id)}" onclick="showTaskDetail(this.dataset.id)">\${title}</td>
      <td style="cursor:pointer" data-id="\${esc(t.id)}" onclick="showTaskDetail(this.dataset.id)">\${time}</td>
      <td style="cursor:pointer" data-id="\${esc(t.id)}" onclick="showTaskDetail(this.dataset.id)">\${completed}</td>
    </tr>\`;
  }).join('');
  document.getElementById('lastUpdate').textContent = 'Updated ' + new Date().toLocaleTimeString();
}

let selectedIds = new Set();

function toggleSelectAll(el) {
  const checked = el.checked;
  document.querySelectorAll('.task-check').forEach(cb => {
    cb.checked = checked;
    const id = cb.dataset.id;
    if (checked) selectedIds.add(id); else selectedIds.delete(id);
  });
  updateBulkUI();
}

function toggleTaskSelect(el) {
  const id = el.dataset.id;
  if (el.checked) selectedIds.add(id); else selectedIds.delete(id);
  updateBulkUI();
}

function updateBulkUI() {
  const count = selectedIds.size;
  document.getElementById('bulkActions').style.display = count > 0 ? 'inline' : 'none';
  document.getElementById('selectionCount').textContent = count > 0 ? count + ' selected' : '';
}

async function updatePriority(id, priority) {
  try {
    await authFetch('/api/tasks/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: Number(priority) })
    });
    fetchData();
  } catch (e) { alert('Failed to update priority: ' + e.message); }
}

async function bulkApprove() {
  if (!selectedIds.size) return;
  if (!confirm('Approve ' + selectedIds.size + ' task(s)?')) return;
  try {
    await authFetch('/api/tasks/bulk/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [...selectedIds], approved_by: getOperatorName() })
    });
    fetchData();
  } catch (e) { alert('Bulk approve failed: ' + e.message); }
}

async function bulkReject() {
  if (!selectedIds.size) return;
  const reason = prompt('Rejection reason (optional):');
  if (reason === null) return;
  try {
    await authFetch('/api/tasks/bulk/reject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [...selectedIds], rejected_by: getOperatorName(), reason: reason || null })
    });
    fetchData();
  } catch (e) { alert('Bulk reject failed: ' + e.message); }
}

async function bulkDelete() {
  if (!selectedIds.size) return;
  if (!confirm('Permanently delete ' + selectedIds.size + ' task(s)?')) return;
  try {
    await authFetch('/api/tasks/bulk/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [...selectedIds] })
    });
    fetchData();
  } catch (e) { alert('Bulk delete failed: ' + e.message); }
}

async function exportTasks(format) {
  try {
    const res = await authFetch('/api/tasks/export?format=' + format);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'tasks.' + format;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) { alert('Export failed: ' + e.message); }
}

fetchData();
startLiveUpdates();
// Fallback: if the stream has not opened within 10s (a proxy that buffers
// events, an extension that blocks it), poll so the table still refreshes.
fallbackTimer = setTimeout(() => {
  fallbackTimer = null;
  if (liveOpened || pollTimer) return;
  pollTimer = setInterval(fetchData, 5000);
}, 10000);
</script>
</body>
</html>`;
