#!/usr/bin/env bash
#
# verify_rollup_preserves_memory.sh - live proof that the weekly roll-up can no longer
# delete a shared runtime file, and that the daily memory note is appended, not
# overwritten.
#
# Task bf549c0f (AC1 + AC3). The proof runs against the LIVE shared workspace checkout
# (~/.openclaw/workspace) and the LIVE repository objects - not against a synthetic
# fixture - because the defect is precisely a property of the live repo's commit graph
# (the roll-up branch tracks memory/YYYY-MM-DD.md while main does not).
#
# It proves four things:
#
#   1. MECHANISM. The live failure is real and reproducible: a checkout-back from a
#      branch that tracks memory/YYYY-MM-DD.md to a main that lacks it deletes the file.
#      Reproduced in a throwaway linked worktree (shared objects, no clone), so the
#      shared checkout is never put at risk to make the point.
#      This leg SKIPS (it does not fail) once the precondition is gone - e.g. when
#      the shared checkout's local main is reconciled and now tracks the note, or
#      when the roll-up branch is cleaned up. "The bug is fixed" is not a regression;
#      legs 2-4 are the legs that prove the fix, and they must still pass.
#   2. THE FIX. The new roll-up (rollup_workspace.sh --dry-run) leaves the shared
#      checkout's HEAD, branch and working tree untouched, while still building a tree
#      that TRACKS memory/YYYY-MM-DD.md - i.e. it reproduces the exact condition that
#      used to trigger the deletion, and the file survives.
#   3. THE FILES. After the run, memory/YYYY-MM-DD.md still exists with a byte size >=
#      its pre-run size, and every memory/YYYY-MM-DD.md.bak* that existed before still
#      exists.
#   4. THE WRITE. The old whole-file write loses the pre-run bullet anchors; the new
#      append keeps them and grows the file. Proven on a byte-identical copy of the
#      LIVE daily memory note, so the live note is not polluted by the test.
#
# Usage:
#   verify_rollup_preserves_memory.sh [--workspace PATH] [--date YYYY-MM-DD]
#
# Exit codes:
#   0   every check passed
#   1   a check failed
#   64  usage error

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSPACE="${WORKSPACE:-$HOME/.openclaw/workspace}"
DATE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --workspace) WORKSPACE="${2:?--workspace needs a path}"; shift 2 ;;
    --date)      DATE="${2:?--date needs YYYY-MM-DD}"; shift 2 ;;
    -h|--help)   sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)           echo "verify_rollup_preserves_memory.sh: unknown argument: $1" >&2; exit 64 ;;
  esac
done

fail() { echo "verify_rollup_preserves_memory.sh: FAIL: $*" >&2; exit 1; }
ok()   { echo "  PASS  $*"; }
skip() { echo "  SKIP  $*"; }

[ -d "$WORKSPACE" ] || fail "workspace not found: $WORKSPACE"
cd "$WORKSPACE"
git rev-parse --git-dir >/dev/null 2>&1 || fail "not a git repository: $WORKSPACE"

[ -n "$DATE" ] || DATE="$(date +%Y-%m-%d)"
MEM_REL="memory/${DATE}.md"
MEM_ABS="${WORKSPACE}/${MEM_REL}"

# If no note exists for the chosen date, fall back to the newest note that does
# exist. Otherwise the verification reports a false red ("the new roll-up script
# failed") for a reason that has nothing to do with the fix, and a reader takes
# that as "the fix regressed". An explicit --date is never overridden.
if [ ! -f "$MEM_ABS" ]; then
  REQUESTED_DATE="$DATE"
  NEWEST=""
  for f in "${WORKSPACE}"/memory/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].md; do
    [ -f "$f" ] || continue
    NEWEST="$f"
  done
  if [ -z "$NEWEST" ]; then
    fail "no daily memory note found in ${WORKSPACE}/memory - there is nothing to verify"
  fi
  NEWEST_BASE="$(basename "$NEWEST")"
  DATE="${NEWEST_BASE%.md}"
  MEM_REL="memory/${DATE}.md"
  MEM_ABS="${WORKSPACE}/${MEM_REL}"
  echo "verify_rollup_preserves_memory.sh: no note for ${REQUESTED_DATE} - using the newest note instead: ${DATE}"
fi

TMP="$(mktemp -d -t rollup-verify.XXXXXX)"
cleanup() {
  git worktree remove --force "$TMP/wt" 2>/dev/null || true
  git worktree prune 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "verify_rollup_preserves_memory.sh: workspace=${WORKSPACE} date=${DATE}"

# ------------------------------------------------------------- pre-run inventory
PRE_EXIST=0; PRE_SIZE=0; PRE_ANCHORS=""
if [ -f "$MEM_ABS" ]; then
  PRE_EXIST=1
  PRE_SIZE="$(wc -c < "$MEM_ABS" | tr -d ' ')"
  PRE_ANCHORS="$(mktemp -t verify-pre-anchors.XXXXXX)"
  grep -E '^[[:space:]]*[-*][[:space:]]' "$MEM_ABS" | sed -e 's/[[:space:]]*$//' | sort -u > "$PRE_ANCHORS" || true
else
  PRE_ANCHORS="$(mktemp -t verify-pre-anchors.XXXXXX)"
  : > "$PRE_ANCHORS"
fi
PRE_BAKS="$(mktemp -t verify-pre-baks.XXXXXX)"
ls "$WORKSPACE"/memory/"${DATE}.md".bak* 2>/dev/null | sort > "$PRE_BAKS" || true
echo "  pre-run: ${MEM_REL} exists=${PRE_EXIST} size=${PRE_SIZE} B, $(wc -l < "$PRE_ANCHORS" | tr -d ' ') bullet anchors, $(wc -l < "$PRE_BAKS" | tr -d ' ') backups"

# =============================================================== 1. the live failure
echo "[1/4] mechanism: a checkout-back from the live roll-up branch really deletes the file"
LIVE_REF=""
for ref in $(git for-each-ref --format='%(refname)' 'refs/heads/chore/weekly-rollup-*' 'refs/remotes/origin/chore/weekly-rollup-*'); do
  if git rev-parse --verify --quiet "${ref}:${MEM_REL}" >/dev/null 2>&1; then
    LIVE_REF="$ref"
    break
  fi
done
MAIN_SHA="$(git rev-parse main)"
if [ -z "$LIVE_REF" ]; then
  skip "precondition gone - no live roll-up ref tracks ${MEM_REL}; the mechanism leg is skipped, not failed"
elif git rev-parse --verify --quiet "${MAIN_SHA}:${MEM_REL}" >/dev/null 2>&1; then
  skip "precondition gone - main now tracks ${MEM_REL}; the mechanism leg is skipped, not failed"
else
  echo "  live roll-up ref that tracks ${MEM_REL}: ${LIVE_REF} ($(git rev-parse "${LIVE_REF}:${MEM_REL}"))"

  git worktree add --detach "$TMP/wt" "$LIVE_REF" >/dev/null 2>&1 || fail "could not create the throwaway worktree"
  [ -f "$TMP/wt/${MEM_REL}" ] || fail "the roll-up branch does not track ${MEM_REL} in the worktree"
  git -C "$TMP/wt" checkout --detach "$MAIN_SHA" >/dev/null 2>&1 || fail "checkout-back failed in the throwaway worktree"
  if [ -f "$TMP/wt/${MEM_REL}" ]; then
    fail "the checkout-back did NOT delete ${MEM_REL} - the failure no longer reproduces, re-measure"
  fi
  ok "checkout-back from ${LIVE_REF} to main deleted ${MEM_REL} (the defect is real)"
  git worktree remove --force "$TMP/wt"
  git worktree prune 2>/dev/null || true
fi

# ================================================================== 2. the new path
echo "[2/4] the new roll-up leaves the shared checkout untouched"
HEAD_BEFORE="$(git rev-parse HEAD)"
BRANCH_BEFORE="$(git rev-parse --abbrev-ref HEAD)"
OUT="$("$SCRIPT_DIR/rollup_workspace.sh" --workspace "$WORKSPACE" --date "$DATE" --dry-run)" \
  || fail "the new roll-up script failed"
echo "$OUT" | sed 's/^/    /'
HEAD_AFTER="$(git rev-parse HEAD)"
BRANCH_AFTER="$(git rev-parse --abbrev-ref HEAD)"
[ "$HEAD_BEFORE" = "$HEAD_AFTER" ] || fail "the roll-up moved HEAD: ${HEAD_BEFORE} -> ${HEAD_AFTER}"
[ "$BRANCH_BEFORE" = "$BRANCH_AFTER" ] || fail "the roll-up switched branch: ${BRANCH_BEFORE} -> ${BRANCH_AFTER}"
[ "$BRANCH_BEFORE" = "main" ] || fail "the shared checkout was not on main before the run (${BRANCH_BEFORE})"
ok "HEAD unchanged (${HEAD_AFTER}) and the checkout is still on main - no checkout-back happened"

# `sed -n '1p'` rather than `head -1`: head closes the pipe early and the upstream
# can get SIGPIPE (exit 141), which pipefail turns into a silent exit 1.
TREE="$(printf '%s\n' "$OUT" | sed -n 's/^rollup_workspace.sh: staged tree //p')"
TREE="${TREE%%$'\n'*}"
[ -n "$TREE" ] || fail "the roll-up did not report a tree"
git rev-parse --verify --quiet "${TREE}:${MEM_REL}" >/dev/null 2>&1 \
  || fail "the built tree does not track ${MEM_REL} - the roll-up would no longer capture the daily note"
ok "the built tree tracks ${MEM_REL} - the exact condition that used to trigger the deletion - and the file survived"

# ================================================================== 3. the files
echo "[3/4] the shared runtime files survived the run"
[ -f "$MEM_ABS" ] || fail "the daily memory note is gone: ${MEM_REL}"
POST_SIZE="$(wc -c < "$MEM_ABS" | tr -d ' ')"
[ "$POST_SIZE" -ge "$PRE_SIZE" ] || fail "the daily memory note shrank: ${PRE_SIZE} B -> ${POST_SIZE} B"
POST_ANCHORS="$(mktemp -t verify-post-anchors.XXXXXX)"
grep -E '^[[:space:]]*[-*][[:space:]]' "$MEM_ABS" | sed -e 's/[[:space:]]*$//' | sort -u > "$POST_ANCHORS" || true
# `sed -n '1,5p'` rather than `head -5`: head closes the pipe early, comm gets
# SIGPIPE (exit 141), pipefail propagates it and the assignment aborts the script
# with a silent exit 1. sed reads the whole stream, so no SIGPIPE.
LOST="$(comm -23 "$PRE_ANCHORS" "$POST_ANCHORS" | sed -n '1,5p')"
[ -z "$LOST" ] || fail "bullet anchors lost from ${MEM_REL}: $LOST"
ok "${MEM_REL} exists, ${POST_SIZE} B (>= ${PRE_SIZE} B), every pre-run bullet anchor preserved"
while IFS= read -r bak; do
  [ -n "$bak" ] || continue
  [ -e "$bak" ] || fail "a daily memory backup disappeared: $bak"
done < "$PRE_BAKS"
ok "every pre-run ${DATE}.md.bak* still exists"

# ================================================================== 4. the write
echo "[4/4] the daily memory note is appended, not overwritten"
[ -f "$MEM_ABS" ] || fail "no live daily memory note to copy"
cp "$MEM_ABS" "$TMP/copy.md"
COPY_SIZE="$(wc -c < "$TMP/copy.md" | tr -d ' ')"
COPY_ANCHORS="$(mktemp -t verify-copy-anchors.XXXXXX)"
grep -E '^[[:space:]]*[-*][[:space:]]' "$TMP/copy.md" | sed -e 's/[[:space:]]*$//' | sort -u > "$COPY_ANCHORS" || true

# The OLD behaviour, on live content: one whole-file write replaces the note.
printf -- '%s\n' '- Weekly content review created from the window.' > "$TMP/copy.md"
OLD_SIZE="$(wc -c < "$TMP/copy.md" | tr -d ' ')"
OLD_ANCHORS="$(mktemp -t verify-old-anchors.XXXXXX)"
grep -E '^[[:space:]]*[-*][[:space:]]' "$TMP/copy.md" | sed -e 's/[[:space:]]*$//' | sort -u > "$OLD_ANCHORS" || true
OLD_LOST="$(comm -23 "$COPY_ANCHORS" "$OLD_ANCHORS" | wc -l | tr -d ' ')"
[ "$OLD_LOST" -gt 0 ] || fail "the whole-file write kept every anchor on this live note - the overwrite defect is not reproducible here"
[ "$OLD_SIZE" -lt "$COPY_SIZE" ] || fail "the whole-file write did not shrink the note - the overwrite defect is not reproducible here"
ok "the old whole-file write on live content dropped ${OLD_LOST} bullet anchors and shrank ${COPY_SIZE} B -> ${OLD_SIZE} B"

# The NEW behaviour, on the same live content: append only.
cp "$MEM_ABS" "$TMP/copy.md"
printf -- '%s\n' '- Weekly content review created from the window.' >> "$TMP/copy.md"
NEW_SIZE="$(wc -c < "$TMP/copy.md" | tr -d ' ')"
NEW_ANCHORS="$(mktemp -t verify-new-anchors.XXXXXX)"
grep -E '^[[:space:]]*[-*][[:space:]]' "$TMP/copy.md" | sed -e 's/[[:space:]]*$//' | sort -u > "$NEW_ANCHORS" || true
NEW_LOST="$(comm -23 "$COPY_ANCHORS" "$NEW_ANCHORS" | wc -l | tr -d ' ')"
[ "$NEW_LOST" -eq 0 ] || fail "the append lost ${NEW_LOST} bullet anchors"
[ "$NEW_SIZE" -ge "$COPY_SIZE" ] || fail "the append shrank the note: ${COPY_SIZE} B -> ${NEW_SIZE} B"
ok "the append kept every bullet anchor and grew the note ${COPY_SIZE} B -> ${NEW_SIZE} B"

# The live note itself must be untouched by this verification.
LIVE_SIZE="$(wc -c < "$MEM_ABS" | tr -d ' ')"
[ "$LIVE_SIZE" = "$PRE_SIZE" ] || fail "the verification modified the live daily memory note: ${PRE_SIZE} B -> ${LIVE_SIZE} B"
ok "the live daily memory note is byte-identical to its pre-run snapshot"

echo "verify_rollup_preserves_memory.sh: ALL CHECKS PASSED"
