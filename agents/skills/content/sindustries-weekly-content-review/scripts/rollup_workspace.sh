#!/usr/bin/env bash
#
# rollup_workspace.sh - weekly workspace roll-up that NEVER deletes a shared runtime file.
#
# Task bf549c0f (urgent). The old Step 7 ran, inside the shared workspace checkout:
#
#     git checkout -b chore/weekly-rollup-<date>
#     git add --all
#     git commit ... && git push -u origin <branch>
#     gh pr create ...
#     git checkout main            <-- the destructive step
#
# `git add --all` had just staged every untracked runtime file onto the branch
# (memory/YYYY-MM-DD.md and its .bak backups among them), and `git checkout main`
# deletes every path the branch tracks that main does not have. The roll-up therefore
# destroyed the shared daily memory file AND its backups on every Friday, on a schedule
# (live proof: branch chore/weekly-rollup-2027-01-01 tip 234a3b95 tracks
# memory/2027-01-01.md; main d59b8046 does not).
#
# The fix is structural, not cosmetic: this script contains NO `git checkout` at all.
# It stages the shared working tree through an ISOLATED INDEX (GIT_INDEX_FILE) and
# builds the commit with `git commit-tree`, so the shared checkout's HEAD, its real
# index and its working tree are never modified. The roll-up branch is moved by ref
# and pushed from there. Because nothing ever checks out, no checkout-back can delete
# a working-tree file.
#
# The daily memory note is APPENDED, never overwritten: the cron's summary line is
# written with `>>`, and the script asserts afterwards that the file did not shrink
# and that every pre-run bullet anchor survived.
#
# Usage:
#   rollup_workspace.sh [--workspace PATH] [--date YYYY-MM-DD] [--branch NAME]
#                        [--summary "bullet text"] [--dry-run] [--no-push]
#
# Exit codes:
#   0   ok
#   1   failure (assertion, git, or PR creation)
#   64  usage error

set -euo pipefail

WORKSPACE="${WORKSPACE:-$HOME/.openclaw/workspace}"
DATE=""
BRANCH_OVERRIDE=""
SUMMARY=""
DRY_RUN=0
NO_PUSH=0
GIT_INDEX_FILE=""

usage() {
  sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --workspace)   WORKSPACE="${2:?--workspace needs a path}"; shift 2 ;;
    --date)        DATE="${2:?--date needs YYYY-MM-DD}"; shift 2 ;;
    --branch)      BRANCH_OVERRIDE="${2:?--branch needs a name}"; shift 2 ;;
    --summary)     SUMMARY="${2:?--summary needs text}"; shift 2 ;;
    --dry-run)     DRY_RUN=1; shift ;;
    --no-push)     NO_PUSH=1; shift ;;
    -h|--help)     usage; exit 0 ;;
    *)             echo "rollup_workspace.sh: unknown argument: $1" >&2; usage >&2; exit 64 ;;
  esac
done

fail() { echo "rollup_workspace.sh: FAIL: $*" >&2; exit 1; }

[ -d "$WORKSPACE" ] || fail "workspace not found: $WORKSPACE"
cd "$WORKSPACE"
git rev-parse --git-dir >/dev/null 2>&1 || fail "not a git repository: $WORKSPACE"

# The cron runs as Quinn; the roll-up PR is opened on Quinn's identity.
if [ -z "${QUINN_GITHUB_TOKEN:-}" ] && [ -f "$HOME/.openclaw/.env" ]; then
  set -a; . "$HOME/.openclaw/.env"; set +a
fi

[ -n "$DATE" ] || DATE="$(date +%Y-%m-%d)"
BRANCH="${BRANCH_OVERRIDE:-chore/weekly-rollup-${DATE}}"
MEM_REL="memory/${DATE}.md"
MEM_ABS="${WORKSPACE}/${MEM_REL}"

TMP_INDEX="$(mktemp -t rollup-index.XXXXXX)"
rm -f "$TMP_INDEX"   # git refuses to read a zero-length index file
TMP_PRE_ANCHORS="$(mktemp -t rollup-pre-anchors.XXXXXX)"
TMP_POST_ANCHORS="$(mktemp -t rollup-post-anchors.XXXXXX)"
TMP_PRE_BAKS="$(mktemp -t rollup-pre-baks.XXXXXX)"
TMP_POST_BAKS="$(mktemp -t rollup-post-baks.XXXXXX)"
cleanup() { rm -f "$TMP_INDEX" "$TMP_PRE_ANCHORS" "$TMP_POST_ANCHORS" "$TMP_PRE_BAKS" "$TMP_POST_BAKS"; }
trap cleanup EXIT

# Bullet anchors: the bullet lines of a memory note. Two runs are compared by anchor
# set, so a whole-file rewrite is detected as "anchors lost" even when the file grows.
anchor_set() {
  [ -f "$1" ] || return 0
  # `|| true` is REQUIRED: under `set -euo pipefail` a note with no bullet line makes
  # grep exit 1, pipefail propagates it, and the bare `anchor_set ... > file` call
  # would abort the whole roll-up with a silent exit 1 and no message.
  { grep -E '^[[:space:]]*[-*][[:space:]]' "$1" || true; } | sed -e 's/[[:space:]]*$//' | sort -u
}

# ---------------------------------------------------------------- pre-run inventory
PRE_EXIST=0
PRE_SIZE=0
if [ -f "$MEM_ABS" ]; then
  PRE_EXIST=1
  PRE_SIZE="$(wc -c < "$MEM_ABS" | tr -d ' ')"
fi
anchor_set "$MEM_ABS" > "$TMP_PRE_ANCHORS"
ls "$WORKSPACE"/memory/"${DATE}.md".bak* 2>/dev/null | sort > "$TMP_PRE_BAKS" || true

# ------------------------------------------------- append-only daily memory write
# The cron summary is APPENDED. `>>` only. Never `>`, never a whole-file write.
if [ -n "$SUMMARY" ]; then
  printf -- '%s\n' "$SUMMARY" >> "$MEM_ABS"
fi

# ------------------------------------------------- post-run inventory + assertions
POST_EXIST=0
POST_SIZE=0
if [ -f "$MEM_ABS" ]; then
  POST_EXIST=1
  POST_SIZE="$(wc -c < "$MEM_ABS" | tr -d ' ')"
fi
anchor_set "$MEM_ABS" > "$TMP_POST_ANCHORS"
ls "$WORKSPACE"/memory/"${DATE}.md".bak* 2>/dev/null | sort > "$TMP_POST_BAKS" || true

[ "$POST_EXIST" -eq 1 ] || fail "daily memory note disappeared: $MEM_REL"
[ "$POST_SIZE" -ge "$PRE_SIZE" ] || fail "daily memory note shrank: ${PRE_SIZE} B -> ${POST_SIZE} B"
# `sed -n '1,5p'` rather than `head -5`: head closes the pipe early, comm gets
# SIGPIPE (exit 141), pipefail propagates it and the assignment aborts the script
# with a silent exit 1. sed reads the whole stream, so no SIGPIPE.
LOST="$(comm -23 "$TMP_PRE_ANCHORS" "$TMP_POST_ANCHORS" | sed -n '1,5p')"
[ -z "$LOST" ] || fail "daily memory note lost bullet anchors: $LOST"
while IFS= read -r bak; do
  [ -n "$bak" ] || continue
  [ -e "$bak" ] || fail "daily memory backup disappeared: $bak"
done < "$TMP_PRE_BAKS"

# ------------------------------------------------------------ isolated-index staging
# GIT_INDEX_FILE redirects every index write away from the shared .git/index, and
# git commit-tree builds the commit object without touching HEAD. The shared
# checkout is never switched to the roll-up branch and never checked out again.
export GIT_INDEX_FILE="$TMP_INDEX"

git fetch --quiet origin "refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}" 2>/dev/null || true
if git show-ref --verify --quiet "refs/heads/${BRANCH}"; then
  BASE="$(git rev-parse "refs/heads/${BRANCH}")"
elif git show-ref --verify --quiet "refs/remotes/origin/${BRANCH}"; then
  BASE="$(git rev-parse "refs/remotes/origin/${BRANCH}")"
else
  BASE="$(git rev-parse HEAD)"
fi

git read-tree "$BASE"

# --- STAGING SCOPE -------------------------------------------------------------
# `git add --all` sweeps every untracked path in the shared checkout, including
# scratch files, binaries and .bak backups. Task 3ebd08dc (the sibling task) owns
# the allow-list for this block; keep the change confined to this marked region so
# the two tasks do not conflict.
git add --all
# --------------------------------------------------------------------------------

# Belt-and-braces: never let a local env file into the roll-up commit. These paths
# are gitignored already, so this only matters for an already-tracked one.
git ls-files -z -- '.env' '.env.*' '*/.env' '*/.env.*' \
  | xargs -0 -r git reset -q HEAD -- 2>/dev/null || true

TREE="$(git write-tree)"
MESSAGE="chore(docs): weekly workspace roll-up ${DATE}

- state-of-the-nation update
- memory and daily notes
- any accumulated skill/agent/doc edits"

COMMIT="$(git commit-tree "$TREE" -p "$BASE" -m "$MESSAGE")"

echo "rollup_workspace.sh: staged tree ${TREE}"
echo "rollup_workspace.sh: base ${BASE} -> commit ${COMMIT}"
echo "rollup_workspace.sh: daily memory ${MEM_REL} ${PRE_SIZE} B -> ${POST_SIZE} B, anchors preserved"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "rollup_workspace.sh: DRY RUN - no ref update, no push, no PR."
  exit 0
fi

git update-ref "refs/heads/${BRANCH}" "$COMMIT"
echo "rollup_workspace.sh: branch ${BRANCH} -> ${COMMIT}"

if [ "$NO_PUSH" -eq 1 ]; then
  echo "rollup_workspace.sh: --no-push set - skipping push and PR."
  exit 0
fi

git push -u origin "refs/heads/${BRANCH}:refs/heads/${BRANCH}"

GITHUB_TOKEN="${QUINN_GITHUB_TOKEN:-}" GH_CONFIG_DIR="${GH_CONFIG_DIR:-$HOME/.config/gh-quinn}" \
  gh pr create \
    --repo Stoffer-Industries/workspace \
    --base main \
    --head "$BRANCH" \
    --title "chore(docs): weekly workspace roll-up ${DATE}" \
    --body "Weekly roll-up of all workspace changes from the content review cron.

Includes:
- state-of-the-nation updates (What Already Exists / Current Frictions)
- memory files and daily notes accumulated this week
- any skill, agent-def, or doc edits made since last commit

🤖 Generated with [Claude Code](https://claude.com/claude-code)" \
    --assignee quinnstoffer

echo "rollup_workspace.sh: PR opened for ${BRANCH}"
