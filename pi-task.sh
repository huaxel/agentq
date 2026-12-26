#!/usr/bin/env bash
# pi-task.sh — run ONE pinned task input through pi headless in an isolated git
# worktree, then show exit code + cost + diff for your review.
#
#   ./pi-task.sh <issue-number> <provider/model>            # standalone GitHub issue
#   ./pi-task.sh <task-id> <provider/model> --agentq-pinned-input   # queued task
#
# The queued form reads the generic pinned task input (source github, file or
# inline) from stdin and verifies it against AGENTQ_INPUT_SHA256. The standalone
# form fetches the current issue text once and runs it as a github input.
#
# Run it INSIDE a checkout of the target repo. Supervised manual test only —
# see the SECURITY note at the bottom before running anything unattended.
# AGENTQ_WORKTREE — optional existing agentq worktree to reuse instead of creating one.
# AGENTQ_BRANCH   — optional branch label when reusing an agentq worktree.
# AGENTQ_RESULT   — optional path agentq reads the machine-readable result from
#                   (see "Executor result contract" in docs/agentq.md).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESULT_WRITER="${SCRIPT_DIR}/src/runners/result-file.js"
INPUT_READER="${SCRIPT_DIR}/src/runners/executor-input.js"

usage() {
  echo "usage: pi-task.sh <issue-number|task-id> <provider/model> [--agentq-pinned-input]" >&2
}

# There is no default model: a silent default would keep spending a
# subscription the caller may have dropped. agentq always passes the resolved
# model as the second argument.
SUBJECT="${1:-}"
MODEL="${2:-}"
if [ -z "$SUBJECT" ] || [ -z "$MODEL" ]; then
  usage
  exit 2
fi
case "$MODEL" in
  -*) usage; exit 2 ;;
esac
if [ "${3:-}" = --agentq-pinned-input ] && { [ "${AGENTQ_PINNED_INPUT:-}" != 1 ] || [ -z "${AGENTQ_INPUT_SHA256:-}" ] || [ -z "${AGENTQ_WORKTREE:-}" ] || [ -z "${BASE_BRANCH:-}" ]; }; then
  echo "Queued input metadata is missing; forward arguments, stdin, AGENTQ input environment, AGENTQ_WORKTREE and BASE_BRANCH." >&2
  exit 1
fi
# Standalone mode names a GitHub issue, and the issue number also becomes the
# worktree slug below. Validate it BEFORE resolving BASE or the repo root and
# before spending a gh call: a spec is queued (pinned stdin), never fetched by
# number, so a bad number must not fail first with whatever the checkout makes
# of the git preflight (a detached HEAD has no branch to name).
if [ "${AGENTQ_PINNED_INPUT:-}" != 1 ] && [ -z "${AGENTQ_JOB_ID:-}" ]; then
  case "$SUBJECT" in
    ''|*[!0-9]*) echo "pi-task.sh standalone mode needs a positive issue number, got '${SUBJECT}'." >&2; exit 2 ;;
  esac
  case "$SUBJECT" in
    *[1-9]*) : ;;
    *) echo "pi-task.sh standalone mode needs a positive issue number, got '${SUBJECT}'." >&2; exit 2 ;;
  esac
fi

# Git preflight: both modes need BASE and the repo root, and a valid standalone
# run resolves them before any gh call.
BASE="${BASE_BRANCH:-$(git symbolic-ref --short HEAD)}"

root="$(git rev-parse --show-toplevel)"

if [ "${AGENTQ_PINNED_INPUT:-}" = 1 ]; then
  echo "▶ task ${SUBJECT} — using pinned enqueue input"
  task_input="$(cat)"
elif [ -n "${AGENTQ_JOB_ID:-}" ]; then
  echo "Queued task execution requires pinned input; enqueue a new job." >&2
  exit 1
else
  echo "▶ issue #${SUBJECT} — fetching standalone input via gh"
  task_input="$(gh issue view "$SUBJECT" --json number,title,body,url,updatedAt)"
fi
# NUL-delimited fields preserve trailing newlines without shell evaluation.
# The reader owns the digest check and the legacy-to-generic conversion.
{
  IFS= read -r -d '' input_source
  IFS= read -r -d '' ref
  IFS= read -r -d '' title
  IFS= read -r -d '' body
  IFS= read -r -d '' slug
} < <(printf '%s' "$task_input" | node "$INPUT_READER" "$SUBJECT")
unset task_input
if [ -z "${slug:-}" ]; then
  echo "Invalid task input; enqueue a new job rather than fetching replacement text." >&2
  exit 1
fi
wt="${AGENTQ_WORKTREE:-$(mktemp -d)/pi-${slug}}"
branch="${AGENTQ_BRANCH:-$(git -C "$wt" branch --show-current 2>/dev/null || echo "pi/${slug}")}"

echo "▶ worktree ${wt}  (branch ${branch}, base ${BASE})"
if [ -z "${AGENTQ_WORKTREE:-}" ]; then
  # An existing branch may contain unreviewed commits or dirty work.
  if git -C "$root" show-ref --verify --quiet "refs/heads/${branch}"; then
    echo "Refusing to replace existing branch '${branch}'. Inspect it or explicitly reuse its worktree with AGENTQ_WORKTREE." >&2
    exit 1
  fi
  git -C "$root" worktree add -b "$branch" "$wt" "$BASE" >/dev/null
else
  echo "▶ reusing agentq-managed worktree"
fi

# Commit policy from the queue (AGENTQ_COMMIT_MODE=agent|none; unset means agent).
# In none mode the agent must not commit: the reviewer commits under their own
# identity. GIT_AUTHOR_*/GIT_COMMITTER_* arrive here in the environment when a
# commit author is configured, and `env -u AGENTQ_RESULT` below passes them
# through to the agent untouched (it only removes AGENTQ_RESULT).
COMMIT_MODE="${AGENTQ_COMMIT_MODE:-agent}"
if [ "$COMMIT_MODE" = none ]; then
  COMMIT_LINE="Do NOT commit. Leave all changes uncommitted in the working tree for review."
else
  COMMIT_LINE="Make focused commits on this branch as you go."
fi

if [ "$input_source" = github ]; then
read -r -d '' PROMPT <<EOF || true
You are working in a fresh git worktree on branch ${branch}.
Implement this GitHub issue and nothing else.

Issue #${ref}: ${title}

${body}

Constraints:
- ${COMMIT_LINE}
- Run the repo's tests/typecheck if present and make them pass.
- Do NOT push and do NOT open a PR — leave the branch for review.
EOF
else
read -r -d '' PROMPT <<EOF || true
You are working in a fresh git worktree on branch ${branch}.
Implement this specification and nothing else.

Spec: ${title}
Source: ${ref:-inline}

${body}

Constraints:
- ${COMMIT_LINE}
- Run the repo's tests/typecheck if present and make them pass.
- Do NOT push and do NOT open a PR — leave the branch for review.
EOF
fi

# --stop-when: when agentq drain is run with a natural-language stop condition,
# the condition arrives here via AGENTQ_STOP_WHEN. The agent prints
# SHOULD_FULLY_STOP=true as its LAST output line when it believes the objective
# is fully satisfied; agentq scans for that sentinel to end the drain loop.
if [ -n "${AGENTQ_STOP_WHEN:-}" ]; then
  PROMPT="${PROMPT}

Stop condition (set by agentq drain --stop-when):
${AGENTQ_STOP_WHEN}

When you are confident this stop condition is fully satisfied, print this exact
line as the VERY LAST line of your output and then stop:
  SHOULD_FULLY_STOP=true
Otherwise do not print it. Keep working normally toward the task."
fi

# Keep the transcript out of the working tree: a reviewer who runs
# `git add -A` there would otherwise commit prompt text and tool output. A
# worktree's own git dir (`.git/worktrees/<name>/` for a linked worktree) is
# never tracked and goes away with the worktree.
# Reusing a worktree is not permission to reopen the last model conversation.
# Give Pi a nonexistent file in a fresh private directory for this invocation.
git_dir="$(git -C "$wt" rev-parse --absolute-git-dir)"
session_dir="$(mktemp -d "${git_dir}/agentq-pi-session.XXXXXX")"
SESSION="${session_dir}/session.jsonl"
echo "▶ session for this attempt: ${SESSION}"
echo "▶ running pi headless (${MODEL})…"
# pi's stdout is streamed (so the job log stays live) and a bounded copy of its
# last 64 KiB is kept only so the stop sentinel can be checked as the agent's
# LAST line (an issue body that merely mentions it must not end a drain).
# Nothing else is parsed out of this output: agentq reads its metadata from the
# AGENTQ_RESULT file below, because the output also echoes the untrusted task
# text. The copy is bounded by a tail reader behind a FIFO, which keeps
# PIPESTATUS[0] pointing at pi and lets us wait for the copy to finish.
CAPTURE_DIR="$(mktemp -d)"
trap 'rm -rf "$CAPTURE_DIR"' EXIT
OUT_FILE="${CAPTURE_DIR}/tail"
CAPTURE_FIFO="${CAPTURE_DIR}/pipe"
mkfifo "$CAPTURE_FIFO"
# cat opens the FIFO, not tail: uutils tail reopens a FIFO on stdin by path and
# then waits forever if tee has already finished.
cat "$CAPTURE_FIFO" | tail -c 65536 > "$OUT_FILE" &
capture_pid=$!
set +e
# The model must not see AGENTQ_RESULT: only this shell and the writer may
# write the result, so a prompt-injected model cannot forge one.
( cd "$wt" && printf '%s' "$PROMPT" | env -u AGENTQ_RESULT pi --model "$MODEL" --name "$slug" --session "$SESSION" -p ) | tee "$CAPTURE_FIFO"
code="${PIPESTATUS[0]}"
# Whatever sits at the result path now was not written by this script (the
# model may have learned the path from the parent's environment): drop it
# before writing the real result.
if [ -n "${AGENTQ_RESULT:-}" ]; then rm -f "$AGENTQ_RESULT"; fi
set -e
wait "$capture_pid" || true
echo "▶ pi exit code: ${code}   ($([ "$code" -eq 0 ] && echo SUCCESS || echo FAILED/aborted))"

# Cost/usage: pi's session JSONL carries cache-aware usage per turn.
if [ -f "$SESSION" ]; then
  echo "▶ session usage/cost (last usage record):"
  # Human diagnostic only; the result file below carries the same record to
  # agentq, parsed by node rather than matched as text.
  grep '"usage"' "$SESSION" | tail -1 || echo "  (no inline usage record — try: pi --session \"$SESSION\" --print \"/session\")"
else
  echo "▶ no session file at ${SESSION} — pi may have written its default location instead."
  echo "  (the session lives in the worktree's git dir, not the working tree)"
  echo "  find it with: ls -t ~/.pi/agent/sessions | head -3"
fi

UNEXPECTED_FLAG=""
if [ "$COMMIT_MODE" = none ]; then
  echo "▶ uncommitted changes in working tree (no-commit mode):"
  git -C "$wt" status --short || true
  git -C "$wt" --no-pager diff --stat || true
  UNEXPECTED_COMMITS="$(git -C "$wt" rev-list --count "${BASE}..HEAD" 2>/dev/null || echo 0)"
  case "$UNEXPECTED_COMMITS" in ''|*[!0-9]*) UNEXPECTED_COMMITS=0 ;; esac
  if [ "$UNEXPECTED_COMMITS" -gt 0 ]; then
    echo "▶ WARNING: the agent committed ${UNEXPECTED_COMMITS} commit(s) despite no-commit mode; they are recorded in the result file." >&2
    UNEXPECTED_FLAG="--unexpected-commits ${UNEXPECTED_COMMITS}"
  fi
else
echo "▶ commits + diff on ${branch}:"
git -C "$wt" --no-pager log  --oneline "${BASE}..HEAD" || true
git -C "$wt" --no-pager diff --stat "${BASE}...HEAD" || true
fi

# Machine-readable result (AGENTQ_RESULT). JSON is encoded by node, never by
# shell interpolation, and the file is replaced atomically. A failure to write
# it leaves the run's metadata unknown, so it must not change the exit code.
if [ -n "${AGENTQ_RESULT:-}" ]; then
  # UNEXPECTED_FLAG is empty or exactly two words; word splitting is intended.
  if ! node "$RESULT_WRITER" \
    --worktree "$wt" \
    --branch "$branch" \
    --session "$SESSION" \
    --usage-file "$SESSION" \
    --stop-from-file "$OUT_FILE" \
    $UNEXPECTED_FLAG; then
    # Never leave a stale or partial file: agentq reads "missing" instead.
    rm -f "$AGENTQ_RESULT"
    echo "▶ could not write the agentq result file" >&2
  fi
fi
cat <<EOF

── review ──────────────────────────────────────────────
worktree : ${wt}
branch   : ${branch}
inspect  : cd ${wt} && git diff ${BASE}
keep     : git -C ${wt} push -u origin ${branch}   # then open PR yourself
discard  : git -C ${root} worktree remove --force ${wt} && git -C ${root} branch -D ${branch}
────────────────────────────────────────────────────────
EOF

# Diagnostics must not turn a failed agent run into a successful executor.
exit "$code"

# SECURITY — read before unattended use:
# pi has NO permission layer; headless it executes bash + file writes with your
# full user rights (SECURITY.md). For a supervised run on YOUR repo with an issue
# YOU wrote, that's acceptable — you're watching. The moment this runs unattended,
# or the issue text comes from anyone else, wrap this whole invocation in a
# container with egress restricted to the model endpoint. That boundary is the
# only thing between "issue body" and arbitrary code execution on your rack.
