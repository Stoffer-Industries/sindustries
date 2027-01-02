#!/usr/bin/env bash
# AC5 FINAL 24-HOUR AFTER-STATE READ HARNESS -- durable home.
#
# The harness makes the final read ONE command that cannot be fumbled at the
# deadline:
#   - hard-gated on the window close (pinned in the protocol file) unless ALLOW_EARLY=1
#   - IN-SCRIPT double-read guard (run mode): refuses if a FINAL read for this task already
#     exists (the guard lives in the instrument, not only in the prompt prose)
#   - post mode is NOT idempotent: it does not re-run the double-read guard, and the Tasks API
#     has no comment-delete endpoint, so a second post would be permanent. It DOES re-run the
#     body self-check and it DOES refuse a dry-run body.
#   - pre-flight: production health + the Postgres gate function is present
#   - snapshot A -> controlled contrast (3 list-route GETs + 3 detail-route GETs) -> snapshot B
#   - machine diff vs the recorded baselines, then a paste-ready comment body
#   - the paste-ready body is only published on a successful read; a stale one can never be posted
#
# MODES
#   run        (default) take the read against production
#   self-test  offline: generate a body from the snapshot CSVs and run the body
#              self-check. No network, no production contact, nothing posted.
#   post       post an already-generated body to the Tasks API -- AFTER the same
#              self-check the run path uses. This is the only supported way to
#              post; a hand-post bypasses the guard and is not a supported path.
#
# The canonical marker, the body self-check and the exit-code table all live in
# scripts/ac5-final-read-diff.py -- ONE definition each, in the component that
# writes the body. The marker string is deliberately absent from this file.
#
# EXIT CODES
#   The canonical exit-code table is enumerated in ac5-final-read-diff.py
#   (single source of truth). Run:
#     python3 scripts/ac5-final-read-diff.py --exit-codes
#   Every `exit N` in this script is asserted against that table by
#   tests/test_ac5_final_read.py.
#
# INPUTS (explicit, env-driven; no absolute paths are baked in)
#   AC5_PROTOCOL      path to the pinned protocol JSON
#                     (default: scripts/ac5-final-read-protocol.json)
#   AC5_WORKDIR       where snapshots, the report and the body are written
#                     (default: ${TMPDIR:-/tmp}/ac5-final-read)
#   AC5_PSQ           the psql wrapper used to read production
#                     (default: psql)
#   AC5_SNAPSHOT_SQL  the snapshot SQL file
#   AC5_SUMMARY_SQL   the summary SQL file
#   AC5_A_CSV/AC5_B_CSV  the two snapshot CSVs (self-test mode)
#
# Read-only against production. Writes only inside AC5_WORKDIR.
set -eu

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DIFF="$SCRIPT_DIR/ac5-final-read-diff.py"

MODE="${1:-run}"

# Is the body being composed a DRY rehearsal? ONE flag drives both the body
# (the writer stamps it) and the self-check (it is told the body is dry), so
# the body and the check can never disagree about it. They did, and the dry
# path could never pass.
DRY=0

PROTOCOL="${AC5_PROTOCOL:-$SCRIPT_DIR/ac5-final-read-protocol.json}"
WORKDIR="${AC5_WORKDIR:-${TMPDIR:-/tmp}/ac5-final-read}"
PSQ="${AC5_PSQ:-psql}"
SNAPSHOT_SQL="${AC5_SNAPSHOT_SQL:-}"
SUMMARY_SQL="${AC5_SUMMARY_SQL:-}"

BODY="$WORKDIR/ac5-final-body.txt"
REPORT="$WORKDIR/ac5-final-report.txt"

# --- the canonical exit-code table (from the one place it is enumerated) ---
print_exit_codes() {
  python3 "$DIFF" --exit-codes
}

# die <code> <message...> -- print the failure and the canonical table, then exit.
die() {
  local code="$1"; shift
  echo
  echo "FAILED ($code): $*"
  echo "--- canonical exit codes ---"
  print_exit_codes || true
  exit "$code"
}

# The marker lives in the writer. This script never hardcodes it.
CANONICAL_MARKER=$(python3 "$DIFF" --print-marker)

# --- pinned protocol constants (explicit inputs, not inline literals) ---
if [[ ! -f "$PROTOCOL" ]]; then
  die 4 "the protocol file is missing: $PROTOCOL"
fi
PROTOCOL_JSON=$(cat "$PROTOCOL")
read_protocol() {
  python3 - "$PROTOCOL" "$1" <<'PY'
import json, sys
data = json.loads(open(sys.argv[1]).read())
value = data.get(sys.argv[2], "")
print(value if value is not None else "")
PY
}
WINDOW_CLOSE=$(read_protocol window_close)
DEPLOY_TS=$(read_protocol deploy_ts)
MIGRATION_TS=$(read_protocol migration_ts)
BASE_LABEL=$(read_protocol baseline_label)
TASK_ID=$(read_protocol task_id)

mkdir -p "$WORKDIR"

# ---------------------------------------------------------------------------
# BODY SELF-CHECK -- delegated to the one implementation, in the writer.
# Fail-closed: a non-zero exit here means "post NOTHING".
# ---------------------------------------------------------------------------
body_self_check() {
  local dry="$1"
  if [[ "$dry" == "1" ]]; then
    python3 "$DIFF" --self-check "$BODY" --dry-validation
  else
    python3 "$DIFF" --self-check "$BODY"
  fi
}

# generate_body <a.csv> <b.csv> -- write the body, stamping it when the run is dry.
# The stamp is applied by the WRITER, while the body is composed, so a dry body
# is stamped BEFORE the self-check runs. The old order stamped it afterwards and
# the dry path could never pass.
generate_body() {
  if [[ "$DRY" == "1" ]]; then
    python3 "$DIFF" "$1" "$2" --protocol "$PROTOCOL" --body-out "$BODY" --dry-validation
  else
    python3 "$DIFF" "$1" "$2" --protocol "$PROTOCOL" --body-out "$BODY"
  fi
}

# ---------------------------------------------------------------------------
# MODE: self-test -- offline. Generates a body from the snapshot CSVs and runs
# the body self-check against it. Touches nothing but AC5_WORKDIR.
# ---------------------------------------------------------------------------
if [[ "$MODE" == "self-test" ]]; then
  A_CSV="${AC5_A_CSV:-$WORKDIR/ac5-final-A.csv}"
  B_CSV="${AC5_B_CSV:-$WORKDIR/ac5-final-B.csv}"
  echo "=============================================================="
  echo "AC5 HARNESS SELF-TEST (offline -- no production contact, nothing posted)"
  echo "=============================================================="

  if [[ ! -s "$A_CSV" || ! -s "$B_CSV" ]]; then
    # Synthesize a minimal zero-delta pair so the self-test always runs.
    echo "no snapshot CSVs found -- synthesizing a zero-delta pair"
    printf 'metric,calls,rows,statements,first_seen,entries_first_seen_after_deploy,calls_baseline,rows_baseline,statements_baseline\n' > "$A_CSV"
    printf 'metric,calls,rows,statements,first_seen,entries_first_seen_after_deploy,calls_baseline,rows_baseline,statements_baseline\n' > "$B_CSV"
    printf 'oldpath_group,0,0,0,,0,0,0,0\n' >> "$A_CSV"
    printf 'oldpath_group,0,0,0,,0,0,0,0\n' >> "$B_CSV"
  fi

  # A self-test is a rehearsal, never the AC5 read. ALLOW_EARLY=1 makes it a
  # DRY rehearsal: the writer stamps the body and the self-check is told the
  # body is dry, so the rehearsal exits 0 with a stamped body instead of dying
  # with "post NOTHING".
  if [[ "${ALLOW_EARLY:-0}" == "1" ]]; then
    DRY=1
  fi

  rm -f "$BODY"
  generate_body "$A_CSV" "$B_CSV" > "$REPORT"
  echo
  echo "--- BODY SELF-CHECK ---"
  body_self_check "$DRY" || die 9 "the generated body failed its own self-check"
  echo "self-test OK: the generated body carries the canonical marker and passes the self-check."
  exit 0
fi

# ---------------------------------------------------------------------------
# MODE: post -- the ONLY supported way to put the body on the task. It runs
# the same self-check the run path uses, immediately before the write, so no
# evidence can reach the task without passing the guard. (Hand-posting is not
# a supported path: it is exactly what let a valid body reach the task
# without the guard ever seeing it.)
# ---------------------------------------------------------------------------
if [[ "$MODE" == "post" ]]; then
  echo "=============================================================="
  echo "AC5 HARNESS POST (guarded)"
  echo "=============================================================="
  if [[ ! -s "$BODY" ]]; then
    die 9 "there is no body to post at $BODY"
  fi
  echo "--- BODY SELF-CHECK ---"
  # Always judged as a REAL body (dry=0): a body carrying the DRY VALIDATION
  # stamp is a rehearsal and must never be posted, and a real body must not be
  # refused because ALLOW_EARLY happened to be set in the environment.
  body_self_check 0 || die 9 "the body failed its own self-check; post NOTHING"

  set -a
  [ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"
  set +a
  if [[ -z "${TASKS_API_BASE_URL:-}" || -z "${ROWAN_TASKS_API_APPROVAL_TOKEN:-}" ]]; then
    die 8 "TASKS_API_BASE_URL or ROWAN_TASKS_API_APPROVAL_TOKEN is not set; refusing to post"
  fi

  echo "posting the body verbatim to task $TASK_ID"
  http=$(curl -sS -o "$WORKDIR/ac5-final-post.json" -w '%{http_code}' --max-time 60 \
    -X POST "$TASKS_API_BASE_URL/tasks/$TASK_ID/comments" \
    -H "Authorization: Bearer $ROWAN_TASKS_API_APPROVAL_TOKEN" \
    -H 'Content-Type: application/json' \
    --data-binary "$(python3 - "$BODY" <<'PY'
import json, sys
print(json.dumps({"text": open(sys.argv[1]).read()}))
PY
)")
  if [[ "$http" != "2"* ]]; then
    die 8 "the comment POST failed (HTTP $http); see $WORKDIR/ac5-final-post.json"
  fi
  echo "posted: HTTP $http"
  echo "response: $(cat "$WORKDIR/ac5-final-post.json")"
  exit 0
fi

# ---------------------------------------------------------------------------
# MODE: run -- the real read against production.
# ---------------------------------------------------------------------------
now_epoch=$(date -u +%s)
close_epoch=$(date -u -j -f "%Y-%m-%dT%H:%M:%SZ" "$WINDOW_CLOSE" +%s 2>/dev/null || date -u -d "$WINDOW_CLOSE" +%s)

echo "=============================================================="
echo "AC5 FINAL READ -- task $TASK_ID"
echo "started $(date -u +%FT%TZ)   window closes $WINDOW_CLOSE"
echo "=============================================================="

if (( now_epoch < close_epoch )); then
  remain=$(( (close_epoch - now_epoch) / 60 ))
  if [[ "${ALLOW_EARLY:-0}" != "1" ]]; then
    echo "REFUSING: the 24-hour window is not closed (${remain} min remaining)."
    echo "The AC5 read must be taken AFTER $WINDOW_CLOSE. Re-run on a later heartbeat."
    echo "For an instrument dry-run only: ALLOW_EARLY=1 $0 self-test"
    exit 3
  fi
  echo "ALLOW_EARLY=1 -- this is a DRY VALIDATION, not the AC5 read. ${remain} min remain."
  echo "--------------------------------------------------------------"
  DRY=1
else
  echo "window is CLOSED -- this counts as the AC5 after-state read."
  echo "--------------------------------------------------------------"
  # DRY stays 0: with the window closed this IS the real read, even when
  # ALLOW_EARLY=1 happens to be set in the environment.
fi

# ---------------------------------------------------------------------------
# Credentials. Needed by the double-read guard, so they are sourced up front.
# ---------------------------------------------------------------------------
set -a
[ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"
set +a
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy
export NO_PROXY="localhost,127.0.0.1,sindustries.co.nz,api.sindustries.co.nz"

# ---------------------------------------------------------------------------
# DOUBLE-READ GUARD -- lives in the instrument so every actor inherits it.
# A FINAL read for this task that was posted AFTER the window close means the
# read has already been taken: post NOTHING and report. Without this, the
# one-shot deadline job and the heartbeat lane can both take the read on the
# same afternoon, and the Tasks API has no comment-delete endpoint, so the
# duplicate would be permanent.
# ---------------------------------------------------------------------------
if [[ -n "${TASKS_API_BASE_URL:-}" && -n "${ROWAN_TASKS_API_APPROVAL_TOKEN:-}" ]]; then
  echo
  echo "--- DOUBLE-READ GUARD ---"
  guard_json=$(python3 - "$TASKS_API_BASE_URL" "$ROWAN_TASKS_API_APPROVAL_TOKEN" "$CANONICAL_MARKER" "$WINDOW_CLOSE" "$TASK_ID" <<'PY'
import json, sys, urllib.request, datetime
base, token, marker, close, task_id = sys.argv[1:6]
req = urllib.request.Request(
    base.rstrip("/") + "/tasks/" + task_id,
    headers={"Authorization": "Bearer " + token},
)
raw = json.loads(urllib.request.urlopen(req, timeout=40).read().decode())
task = raw.get("data", raw)          # GET answers {"data": {...}}; tolerate a bare body too
close_ts = datetime.datetime.strptime(close, "%Y-%m-%dT%H:%M:%SZ").replace(
    tzinfo=datetime.timezone.utc
).timestamp()
hits = []
for c in (task.get("comments") or []):
    text = c.get("text") or ""
    if marker not in text:
        continue
    created = c.get("createdAt") or c.get("created_at") or ""
    try:
        ts = datetime.datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()
    except Exception:
        ts = 0.0
    if ts > close_ts:
        hits.append({"id": c.get("id"), "createdAt": created})
print(json.dumps(hits))
PY
  ) || { echo "GUARD ERROR: could not read the task comments; the read state is UNKNOWN."; exit 8; }
  echo "existing FINAL reads posted after $WINDOW_CLOSE: $guard_json"
  if [[ "$guard_json" != "[]" ]]; then
    echo "REFUSING: the AC5 read has already been taken ($guard_json)."
    echo "Post NOTHING. Report 'AC5 read already taken -- no action taken'."
    exit 7
  fi
  echo "guard clear: no FINAL read exists yet."
else
  echo
  echo "GUARD ERROR: TASKS_API_BASE_URL or ROWAN_TASKS_API_APPROVAL_TOKEN is not set;"
  echo "the read state is UNKNOWN, so a duplicate read cannot be ruled out. Refusing."
  exit 8
fi

echo
echo "--- PRE-FLIGHT ---"
health=$(curl -sS --max-time 20 https://tasks-api.sindustries.co.nz/health || echo "HEALTH_FETCH_FAILED")
echo "prod /health: $health"
case "$health" in
  *'"status":"ok"'*) ;;
  *) die 4 "production /health is not ok. Do NOT take the AC5 read." ;;
esac

if [[ -z "$SNAPSHOT_SQL" || -z "$SUMMARY_SQL" ]]; then
  die 4 "AC5_SNAPSHOT_SQL and AC5_SUMMARY_SQL must point at the snapshot SQL files"
fi

fn=$($PSQ --csv -t -A -c "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='tasks_api' and p.proname='delivery_evidence_blocks_qa';")
echo "tasks_api.delivery_evidence_blocks_qa present (1=yes): ${fn:-NULL}"
if [[ "$fn" != "1" ]]; then
  die 4 "the gate function is not in production. The deploy premise is broken; do NOT take the AC5 read."
fi

echo
echo "--- SNAPSHOT A ---"
rm -f "$BODY"        # a stale body (e.g. a dry run) must never be postable
$PSQ -f "$SNAPSHOT_SQL"   > "$WORKDIR/ac5-final-A.txt" 2>&1 || die 5 "snapshot A failed"
$PSQ --csv -f "$SUMMARY_SQL" > "$WORKDIR/ac5-final-A.csv" 2>&1 || die 5 "summary A failed"
echo "A taken $(date -u +%FT%TZ)"

echo
echo "--- CONTROLLED CONTRAST ---"
for q in "limit=37&status=open&assignee=Rowan" "limit=23&status=ready&assignee=Rowan" "limit=11&status=doing&assignee=Rowan"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 25 -H "Authorization: Bearer $ROWAN_TASKS_API_APPROVAL_TOKEN" "$TASKS_API_BASE_URL/tasks?$q")
  echo "list   $q -> HTTP $code"
done
for id in 61a4a22b-1d2d-425f-aa91-f0dec027d460 0626a7b6-a82f-4a3b-9c05-70b9d2911f72 c978b91c-4c84-4f7e-a0a1-71392633540d; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 25 -H "Authorization: Bearer $ROWAN_TASKS_API_APPROVAL_TOKEN" "$TASKS_API_BASE_URL/tasks/$id")
  echo "detail /tasks/$id -> HTTP $code"
done
echo "contrast traffic done $(date -u +%FT%TZ)"

echo
echo "--- SNAPSHOT B ---"
$PSQ -f "$SNAPSHOT_SQL"   > "$WORKDIR/ac5-final-B.txt" 2>&1 || die 6 "snapshot B failed"
$PSQ --csv -f "$SUMMARY_SQL" > "$WORKDIR/ac5-final-B.csv" 2>&1 || die 6 "summary B failed"
echo "B taken $(date -u +%FT%TZ)"

echo
echo "--- DIFF + VERDICT ---"
generate_body "$WORKDIR/ac5-final-A.csv" "$WORKDIR/ac5-final-B.csv" | tee "$REPORT"

echo
echo "--- BODY SELF-CHECK ---"
body_self_check "$DRY" || die 9 "the generated body failed its own self-check; post NOTHING"

if [[ "$DRY" == "1" ]]; then
  echo "NOTE: dry run only -- $BODY is stamped NOT THE AC5 READ and must not be posted."
fi

echo
echo "artefacts: $WORKDIR/ac5-final-A.txt $WORKDIR/ac5-final-A.csv $WORKDIR/ac5-final-B.txt $WORKDIR/ac5-final-B.csv $REPORT $BODY"
echo "POSTING CONTRACT: post the body via '$0 post' -- it re-runs the self-check before writing."
echo "The body carries the canonical marker $CANONICAL_MARKER."
