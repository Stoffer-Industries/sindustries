#!/usr/bin/env bash
#
# set-task-workstream.sh - refresh a task's Workstream `Branch:`/`PR:` lines.
#
# Task `0626a7b6` (tech design §2.3, mechanism B): the Workstream `Branch:`/`PR:`
# lines must be refreshed IN THE SAME ACTION that opens, flips or merges the PR,
# so the record can never read `(pending)` while a real PR exists. Today the only
# thing that fills those lines is one prose step in `pr-open/SKILL.md` §5, and
# nothing checks that it happened — which is how `feb028e2` stayed stale for six
# days and 29 merged PRs.
#
# This script is that action's mechanical step. It:
#   1. resolves the task from the branch name (`task-{first 8 chars of the task
#      UUID}-{slug}` is the only existing link from a PR back to a task);
#   2. writes through the narrow server-side endpoint
#      `PATCH {TASKS_API_BASE_URL}/tasks/:id/workstreams`, which rewrites ONLY the
#      `Branch:`/`PR:` lines of one workstream bullet and can never change
#      acceptance-criteria text (so it cannot trip spec drift or revoke an
#      approval);
#   3. reads the task back IN THE SAME RUN and fails if the record does not name
#      the branch and the PR.
#
# The write is idempotent: replaying the same action yields the same description,
# so the event-driven path (the `sync-task-workstream` workflow) and this script
# converge on the same record and the second one is a no-op.
#
# THE SCRIPT EXITS NON-ZERO WHEN THE WRITE DOES NOT LAND. A failed workstream
# write must fail the PR command sequence, not be swallowed: a silently-skipped
# write is exactly the defect this task exists to remove.
#
# Usage:
#   set-task-workstream.sh --branch <task-branch> --pr <pr-url>
#                          [--pr-state opened|ready_for_review|merged|closed]
#                          [--owner <workstream-owner>] [--task-id <uuid>]
#                          [--dry-run]
#
# Exit codes:
#   0   the record carries the branch and the PR (proved by read-back)
#   1   the write failed, or the read-back does not show it
#   64  usage error
#
# Environment:
#   TASKS_API_BASE_URL  default: https://tasks-api.sindustries.co.nz/api/v1
#   TASKS_API_TOKEN     overrides the agent-scoped approval token
#
set -euo pipefail

TASK_BRANCH_RE='^task-([0-9a-fA-F]{8})-[a-zA-Z0-9._-]+$'

usage() {
  # Print the header comment block: every comment line from the second line of the
  # file up to (but not including) the first non-comment line. A hard-coded line
  # range goes stale on the next header edit — and today it already pulled two
  # lines of code (`set -euo pipefail` and the branch regex) into the usage text.
  awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

die() {
  printf 'set-task-workstream: %s\n' "$*" >&2
  exit 1
}

usage_error() {
  printf 'set-task-workstream: %s\n' "$*" >&2
  printf 'usage: set-task-workstream.sh --branch <task-branch> --pr <pr-url> [--pr-state <state>] [--owner <owner>] [--task-id <uuid>] [--dry-run]\n' >&2
  exit 64
}

BRANCH=""
PR_URL=""
PR_STATE=""
OWNER=""
TASK_ID=""
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --branch)    BRANCH="${2-}"; shift 2 ;;
    --pr)        PR_URL="${2-}"; shift 2 ;;
    --pr-state)  PR_STATE="${2-}"; shift 2 ;;
    --owner)     OWNER="${2-}"; shift 2 ;;
    --task-id)   TASK_ID="${2-}"; shift 2 ;;
    --dry-run)   DRY_RUN=1; shift ;;
    -h|--help)   usage; exit 0 ;;
    *)           usage_error "unknown argument '$1'" ;;
  esac
done

[[ -n "$BRANCH" ]] || usage_error '--branch is required'
[[ -n "$PR_URL" ]] || usage_error '--pr is required'

if [[ -n "$PR_STATE" && ! "$PR_STATE" =~ ^(opened|ready_for_review|merged|closed)$ ]]; then
  usage_error "--pr-state must be one of: opened, ready_for_review, merged, closed"
fi

# --- configuration -----------------------------------------------------------

if [[ -z "${TASKS_API_BASE_URL:-}" || -z "${TASKS_API_TOKEN:-}" ]]; then
  if [[ -f "$HOME/.openclaw/.env" ]]; then
    set -a
    # shellcheck disable=SC1091
    . "$HOME/.openclaw/.env"
    set +a
  fi
fi

BASE_URL="${TASKS_API_BASE_URL:-https://tasks-api.sindustries.co.nz/api/v1}"
BASE_URL="${BASE_URL%/}"

resolve_token() {
  if [[ -n "${TASKS_API_TOKEN:-}" ]]; then
    printf '%s' "$TASKS_API_TOKEN"
    return
  fi
  local agent scoped_var scoped
  agent="$(printf '%s' "${OPENCLAW_AGENT_ID:-}" | tr '[:lower:]' '[:upper:]')"
  if [[ -n "$agent" ]]; then
    scoped_var="${agent}_TASKS_API_APPROVAL_TOKEN"
    scoped="${!scoped_var:-}"
    if [[ -n "$scoped" ]]; then
      printf '%s' "$scoped"
      return
    fi
  fi
  printf '%s' "${TASKS_API_APPROVAL_TOKEN:-}"
}

TOKEN="$(resolve_token)"
[[ -n "$TOKEN" ]] || die 'no Tasks API credential found (set TASKS_API_TOKEN, or run with OPENCLAW_AGENT_ID set so the agent-scoped approval token is used)'

# One temp directory holds every request/response body, so the EXIT trap can
# clean up in one place and a failure path cannot leave a body behind.
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# --- resolve the task from the branch ---------------------------------------

TASK_PREFIX=""
if [[ -n "$TASK_ID" ]]; then
  TASK_PREFIX="${TASK_ID:0:8}"
elif [[ "$BRANCH" =~ $TASK_BRANCH_RE ]]; then
  TASK_PREFIX="${BASH_REMATCH[1],,}"
else
  die "branch '$BRANCH' is not a task branch (expected task-{8 hex}-{slug}); the task cannot be resolved from it"
fi

# Every read is STATUS-AWARE. `curl` without `--fail` exits 0 on an HTTP error,
# and an error body carries no `.data` — so an expired credential or an API
# outage looks exactly like "no task carries that prefix". The script already
# exits non-zero there; this makes the MESSAGE say which fault it was, and keeps
# the two apart instead of collapsing them into one wrong sentence.
#
# api_get <path> <body-file> [expected .data type: array|object]
#   0  the read succeeded and the body has the expected shape
#   1  the read failed — the reason is on stderr
api_get() {
  local path="$1" out="$2" want="${3:-}" code="" message=""
  if ! code="$(curl -sS --max-time 60 --retry 2 -o "$out" -w '%{http_code}' \
        -H "Authorization: Bearer $TOKEN" "${BASE_URL}${path}")"; then
    printf 'set-task-workstream: the Tasks API read of %s could not be sent (network error, retries exhausted)\n' "$path" >&2
    return 1
  fi
  if [[ "$code" != "200" ]]; then
    message="$(jq -r '.error.message // ""' "$out" 2>/dev/null || true)"
    printf 'set-task-workstream: the Tasks API read of %s returned HTTP %s%s\n' \
      "$path" "$code" "${message:+ — $message}" >&2
    return 1
  fi
  if [[ -n "$want" ]] && ! jq -e --arg want "$want" 'has("data") and (.data | type == $want)' "$out" >/dev/null 2>&1; then
    printf 'set-task-workstream: the Tasks API read of %s returned HTTP 200 but not the expected shape (expected .data to be a %s)\n' \
      "$path" "$want" >&2
    return 1
  fi
  return 0
}

resolve_task_id() {
  local prefix="$1" id=""
  # `q` narrows by title/description, so it is the cheap path. It does NOT match
  # on id prefix (the list route only casts `q` to a UUID for a full UUID), so
  # the id prefix is filtered here.
  api_get "/tasks?q=${prefix}&limit=100" "$TMP_DIR/search.json" array || return 1
  id="$(jq -r --arg p "$prefix" '[.data[]? | select(.id | ascii_downcase | startswith($p)) | .id] | first // ""' "$TMP_DIR/search.json" 2>/dev/null || true)"
  if [[ -z "$id" ]]; then
    # Fallback: one board read. This is the path for a task whose own description
    # does not yet name its branch (the `Branch:` line still reads `(pending)`).
    api_get "/tasks?limit=10000" "$TMP_DIR/board.json" array || return 1
    id="$(jq -r --arg p "$prefix" '[.data[]? | select(.id | ascii_downcase | startswith($p)) | .id] | first // ""' "$TMP_DIR/board.json" 2>/dev/null || true)"
  fi
  printf '%s' "$id"
}

if [[ -z "$TASK_ID" ]]; then
  if ! TASK_ID="$(resolve_task_id "$TASK_PREFIX")"; then
    die "the Tasks API could not be read — this is NOT 'no task matches prefix'; see the read error above"
  fi
  [[ -n "$TASK_ID" ]] || die "no task matches prefix $TASK_PREFIX (the API answered HTTP 200 on both reads and carried no matching id)"
fi

# --- resolve the PR state ----------------------------------------------------

derive_pr_state() {
  local url="$1" state="" merged_at="" is_draft=""
  if [[ "$url" =~ ^https://github\.com/([^/]+)/([^/]+)/pull/([0-9]+)$ ]] && command -v gh >/dev/null 2>&1; then
    local repo="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}" number="${BASH_REMATCH[3]}" json=""
    if json="$(gh pr view "$number" --repo "$repo" --json state,mergedAt,isDraft 2>/dev/null)"; then
      state="$(jq -r '.state // ""' <<< "$json")"
      merged_at="$(jq -r '.mergedAt // ""' <<< "$json")"
      is_draft="$(jq -r '.isDraft // false' <<< "$json")"
    fi
  fi
  if [[ -n "$merged_at" || "$state" == "MERGED" ]]; then
    printf 'merged'
  elif [[ "$state" == "CLOSED" ]]; then
    printf 'closed'
  elif [[ "$state" == "OPEN" && "$is_draft" == "false" ]]; then
    printf 'ready_for_review'
  else
    printf 'opened'
  fi
}

if [[ -z "$PR_STATE" ]]; then
  PR_STATE="$(derive_pr_state "$PR_URL")"
fi

if [[ "$DRY_RUN" == "1" ]]; then
  printf 'dry run: task=%s branch=%s pr=%s pr_state=%s owner=%s\n' \
    "$TASK_ID" "$BRANCH" "$PR_URL" "$PR_STATE" "${OWNER:-<unset>}"
  exit 0
fi

# --- write -------------------------------------------------------------------

PAYLOAD="$(jq -cn \
  --arg branch "$BRANCH" \
  --arg pr "$PR_URL" \
  --arg prState "$PR_STATE" \
  --arg owner "$OWNER" \
  '{branch: $branch, pr: $pr, prState: $prState} + (if $owner == "" then {} else {owner: $owner} end)')"

RESPONSE_FILE="$TMP_DIR/response.json"

HTTP_CODE="$(curl -sS --max-time 60 --retry 2 -o "$RESPONSE_FILE" -w '%{http_code}' \
  -X PATCH \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "$PAYLOAD" \
  "${BASE_URL}/tasks/${TASK_ID}/workstreams")" || die "the workstream write for task $TASK_ID could not be sent"

# The endpoint answers every refusal with a machine-readable `error.code`, and the
# SAME status carries more than one meaning:
#   409 WORKSTREAM_OWNER_AMBIGUOUS — benign; name the owner with `--owner`.
#   409 AC_TEXT_CHANGED             — a REFUSAL: the record was NOT updated, and
#                                      `--owner` cannot help. This must never read
#                                      as a fixable ambiguity.
#   404 WORKSTREAM_OWNER_NOT_FOUND   — the `--owner` value matches no bullet. The
#                                      endpoint IS deployed, so this is not a
#                                      deployment gap.
#   404 TASK_NOT_FOUND              — the task is missing or archived.
# So classify on the CODE, never on the status alone: a refusal reported as a
# fixable ambiguity points the caller at the wrong remedy, and a bad `--owner`
# reported as a missing deploy sends the operator after a deploy that already
# happened.
ERROR_CODE="$(jq -r '.error.code // ""' "$RESPONSE_FILE" 2>/dev/null || true)"
ERROR_MESSAGE="$(jq -r '.error.message // ""' "$RESPONSE_FILE" 2>/dev/null || true)"

case "$HTTP_CODE" in
  200) ;;
  400)
    printf 'set-task-workstream: HTTP 400 writing task %s (code: %s) — %s\n' \
      "$TASK_ID" "${ERROR_CODE:-unknown}" "${ERROR_MESSAGE:-the request was rejected}" >&2
    jq -c . "$RESPONSE_FILE" 2>/dev/null || true
    exit 1
    ;;
  404)
    if [[ "$ERROR_CODE" == "WORKSTREAM_OWNER_NOT_FOUND" ]]; then
      printf 'set-task-workstream: HTTP 404 writing task %s (code: WORKSTREAM_OWNER_NOT_FOUND) — no workstream bullet matches the requested --owner. The endpoint IS deployed, so this is not a deployment gap: re-run with the owner of the bullet to update. (%s)\n' \
        "$TASK_ID" "${ERROR_MESSAGE:-}" >&2
    elif [[ "$ERROR_CODE" == "TASK_NOT_FOUND" ]]; then
      printf 'set-task-workstream: HTTP 404 writing task %s (code: TASK_NOT_FOUND) — the task does not exist or is archived. (%s)\n' \
        "$TASK_ID" "${ERROR_MESSAGE:-}" >&2
    else
      printf 'set-task-workstream: HTTP 404 writing task %s — this tasks-api host (%s) does not expose PATCH /tasks/:id/workstreams. The endpoint shipped in PR #1306; its deploy has to reach this host before the write can land.\n' \
        "$TASK_ID" "$BASE_URL" >&2
    fi
    jq -c . "$RESPONSE_FILE" 2>/dev/null || true
    exit 1
    ;;
  409)
    case "$ERROR_CODE" in
      WORKSTREAM_OWNER_AMBIGUOUS)
        printf 'set-task-workstream: HTTP 409 writing task %s — the task has more than one workstream bullet, so the endpoint refuses to guess which one to write. Re-run with --owner <the workstream owner>.\n' \
          "$TASK_ID" >&2
        ;;
      AC_TEXT_CHANGED)
        # A REFUSAL, not an ambiguity: the record was NOT updated, and no
        # `--owner` value can make the write permitted. This has to be looked at
        # by a human, so the message must not point at the wrong remedy.
        printf 'set-task-workstream: HTTP 409 writing task %s (code: AC_TEXT_CHANGED) — the endpoint REFUSED the write because the acceptance criteria text would change. The record was NOT updated and --owner will not help: the task description needs a human to look at it. (%s)\n' \
          "$TASK_ID" "${ERROR_MESSAGE:-}" >&2
        ;;
      *)
        printf 'set-task-workstream: HTTP 409 writing task %s (code: %s) — the endpoint refused the write and the record was NOT updated. (%s)\n' \
          "$TASK_ID" "${ERROR_CODE:-unknown}" "${ERROR_MESSAGE:-}" >&2
        ;;
    esac
    jq -c . "$RESPONSE_FILE" 2>/dev/null || true
    exit 1
    ;;
  *)
    printf 'set-task-workstream: HTTP %s writing task %s\n' "$HTTP_CODE" "$TASK_ID" >&2
    jq -c . "$RESPONSE_FILE" 2>/dev/null || true
    exit 1
    ;;
esac

# --- read back in the same run ------------------------------------------------
#
# The point of AC1 is that there is no window in which the PR exists but the task
# record still reads `(pending)`. The write is only believed once the record
# itself says so.

api_get "/tasks/${TASK_ID}" "$TMP_DIR/verify.json" object || die "task $TASK_ID could not be read back after the write"
DESCRIPTION="$(jq -r '.data.description // ""' "$TMP_DIR/verify.json" 2>/dev/null || true)"

if ! grep -qF "$BRANCH" <<< "$DESCRIPTION"; then
  printf 'set-task-workstream: task %s does not name branch %s after the write\n' "$TASK_ID" "$BRANCH" >&2
  exit 1
fi
if ! grep -qF "$PR_URL" <<< "$DESCRIPTION"; then
  printf 'set-task-workstream: task %s does not name PR %s after the write\n' "$TASK_ID" "$PR_URL" >&2
  exit 1
fi

printf 'workstream write verified: task %s carries %s and %s (%s)\n' "$TASK_ID" "$BRANCH" "$PR_URL" "$PR_STATE"
