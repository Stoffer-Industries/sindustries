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
TMP_LOCAL_TRACKED="$(mktemp -t rollup-local-tracked.XXXXXX)"
TMP_COVERED="$(mktemp -t rollup-covered.XXXXXX)"
TMP_UNCOVERED="$(mktemp -t rollup-uncovered.XXXXXX)"
TMP_NOT_JUNK="$(mktemp -t rollup-not-junk.XXXXXX)"
TMP_ALL_INDEX="$(mktemp -t rollup-all-index.XXXXXX)"
TMP_STAGED_SORTED="$(mktemp -t rollup-staged-sorted.XXXXXX)"
cleanup() { rm -f "$TMP_INDEX" "$TMP_PRE_ANCHORS" "$TMP_POST_ANCHORS" "$TMP_PRE_BAKS" "$TMP_POST_BAKS" "$TMP_LOCAL_TRACKED" "$TMP_COVERED" "$TMP_UNCOVERED" "$TMP_NOT_JUNK" "$TMP_ALL_INDEX" "$TMP_STAGED_SORTED"; }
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
# The paths this checkout itself tracks. The coverage check below compares the
# STAGED set against this set, so the workspace's own index - not origin/main -
# is the baseline. The two differ: this checkout is fast-forwarded by a separate
# job and can trail origin/main by hundreds of commits, so origin/main names
# files that have simply not arrived here yet.
git ls-files -z | tr '\0' '\n' | sort > "$TMP_LOCAL_TRACKED"

export GIT_INDEX_FILE="$TMP_INDEX"

git fetch --quiet origin "refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}" 2>/dev/null || true
# Prefer the REMOTE ref. A local branch left behind by an earlier run can be a
# pre-rebuild tip that is NOT an ancestor of what was actually merged (Quinn's
# review note on PR #1361: the local `chore/weekly-rollup-2027-01-01` tip was
# 234a3b95 while the merged remote was 91a37733). Building on that stale tip
# makes the push fail as non-fast-forward, so a same-date re-run breaks. The
# local ref is only used when the branch has never been pushed.
if git show-ref --verify --quiet "refs/remotes/origin/${BRANCH}"; then
  BASE="$(git rev-parse "refs/remotes/origin/${BRANCH}")"
elif git show-ref --verify --quiet "refs/heads/${BRANCH}"; then
  BASE="$(git rev-parse "refs/heads/${BRANCH}")"
else
  BASE="$(git rev-parse HEAD)"
fi

git read-tree "$BASE"

# --- STAGING SCOPE (task 3ebd08dc) ---------------------------------------------
# `git add --all` swept EVERY untracked path in the shared checkout - scratch
# scripts, binary tarballs and .bak backups. Live payload: workspace#124 ("chore
# (docs): weekly workspace roll-up 2027-01-01"), 826 changed files, including
# `.worktree-dirty-backup/**/dirty-state.tar.gz`, `agents/ash/memory/*.bak-p*`
# and ad-hoc scratch scripts such as `agents/ash/q284.py`.
#
# The roll-up now stages an EXPLICIT ALLOW-LIST of intended content, and then
# verifies the STAGED SET (not the working tree): a binary blob or a backup
# artifact that still reaches the staged set fails the run and names the path.
#
# The allow-list is the intended content of a workspace roll-up: the docs, the
# memory notes (root and per-agent), the agent definitions, the skills, the
# runbooks and the tracked app/service content. Everything else - agent scratch
# scripts, shims, .err/.out logs, tarballs, .bak copies, .DS_Store - stays out.
#
# Quinn's review on PR #1362 (reviewed at head 9911d630) found the allow-list
# "silently omits 126 tracked content files": every agent's MEMORY.md, Lox's
# heartbeat instruments, Rowan's dispatch-contract scripts and fixtures, the
# `.agents/` copy of the skills and its lockfile. Measured against origin/main
# (2,388 tracked files) with git's own pathspec engine: 2,234 selected, 154 not
# selected, of which 28 are junk-shaped and 126 are real content. The same
# failure direction as the bug this series exists to fix, with the sign flipped:
# `git add --all` put TOO MUCH in, the narrow allow-list leaves TOO MUCH OUT -
# and unlike the junk case nothing fails. The first edit to
# `agents/lox/tools/heartbeat/ledger309.py` or `agents/rowan/MEMORY.md` simply
# never appears in that week's roll-up commit.
#
# So the intake is TWO TIERS:
#
#   Tier 1 - TRACKED content. `git add -u` over the WHOLE tree minus the junk
#     rules, so every tracked file's modification and deletion is carried. A
#     tracked content file can no longer be omitted by an allow-list that was
#     written against the wrong layout: coverage is structural, not a list that
#     has to be kept in step with the repo.
#   Tier 2 - NEW content. Only new files under the intended content trees are
#     taken. This is where the original bug lived (`git add --all` swept every
#     untracked scratch file), so the intake stays narrow: a scratch script
#     dropped next to an agent's content is never rolled up.
#
# `media/` is gone from the list because every tracked file under it is an
# inbound media artifact, not content.
NEW_CONTENT_PATHS=()
for p in \
  "docs/" "memory/" "infra/" "scripts/" "skills/" "apps/" \
  "services/" "tests/" "tools/" "finance/" ".github/" ".clawhub/" \
  ".agents/" "tmp-nginx/" "agents/lib/" "agents/README.md" \
  "MEMORY.md" "AGENTS.md" "APP_IDEAS.md" ".gitignore" "skills-lock.json"
do
  [ -e "$p" ] && NEW_CONTENT_PATHS+=("$p")
done
for d in agents/*/memory agents/*/skills agents/*/tools agents/*/scripts \
         agents/*/fixtures agents/*/state agents/*/qa-snapshots; do
  [ -d "$d" ] && NEW_CONTENT_PATHS+=("${d}/")
done
for f in agents/*/MEMORY.md agents/*/BOOTSTRAP.md; do
  [ -f "$f" ] && NEW_CONTENT_PATHS+=("$f")
done

# Junk that must never reach the roll-up commit, even inside an allowed path.
# Each entry is "<git pathspec>|<reason>". The reasons are not decoration: the
# coverage check below reports WHY a tracked path was deliberately left out, so
# an exclusion is auditable instead of implicit.
JUNK_RULES=(
  ":(exclude,glob)**/*.bak*|backup copy of a tracked file"
  ":(exclude,glob)**/*.tar|tarball"
  ":(exclude,glob)**/*.tar.gz|tarball"
  ":(exclude,glob)**/*.tgz|tarball"
  ":(exclude,glob)**/*.zip|archive"
  ":(exclude,glob)**/*.gz|compressed artifact"
  ":(exclude,glob)**/.DS_Store|macOS metadata"
  ":(exclude,glob)**/node_modules|vendored dependencies"
  ":(exclude,glob)**/.worktree-dirty-backup/**|worktree backup dump"
  ":(exclude,glob)**/media/inbound/**|inbound media artifact"
  ":(exclude,glob)**/.gh-shim.sh|local GitHub CLI shim"
  ":(exclude,glob)**/*.patch|local patch scratch file"
  ":(exclude,glob)**/*.png|binary image"
  ":(exclude,glob)**/*.jpg|binary image"
  ":(exclude,glob)**/*.jpeg|binary image"
  ":(exclude,glob)**/*.err|local log"
  ":(exclude,glob)**/*.out|local log"
  ":(exclude)agents/ash/q284.py|agent scratch script"
  ":(exclude)agents/ash/blocks284.py|agent scratch script"
  ":(exclude)agents/ash/desc284.txt|agent scratch capture"
  ":(exclude)agents/ash/peek284.mjs|agent scratch script"
  ":(exclude)agents/ash/series284.mjs|agent scratch script"
  ":(exclude)agents/ash/quinn284.txt|agent scratch capture"
  ":(exclude)agents/ash/p346_pr_body.md|agent scratch capture"
  ":(exclude)agents/rowan/post_comment_5279b310.py|agent scratch script"
  ":(exclude)agents/rowan/task-5279b310-comment.md|agent scratch capture"
)
EXCLUDE_PATHS=()
for rule in "${JUNK_RULES[@]}"; do
  EXCLUDE_PATHS+=("${rule%%|*}")
done

if [ "${#NEW_CONTENT_PATHS[@]}" -eq 0 ]; then
  fail "new-content allow-list is empty - refusing to stage the whole tree"
fi

# Tier 1: every tracked path, minus the junk rules.
git add -u -- "${EXCLUDE_PATHS[@]}"
# Tier 2: new files, only under the intended content trees.
git add -- "${NEW_CONTENT_PATHS[@]}" "${EXCLUDE_PATHS[@]}"

# --- deletion guard ------------------------------------------------------------
# `git add --all` also stages DELETIONS for tracked paths that the worktree does
# not have. This checkout can trail origin/main by hundreds of commits, so most
# of those "deletions" are files that simply have not arrived here yet - and a
# roll-up that carried them would DELETE real content from the repository
# (measured: 1,445 deletions staged against base 91a37733). A path that this
# checkout's own HEAD does not track was never deleted here, so it is restored
# from the base instead of being removed.
STAGED_DELETIONS="$(git diff --cached --name-only --diff-filter=D "$BASE" || true)"
RESTORED_DELETIONS=0
while IFS= read -r del_path; do
  [ -n "$del_path" ] || continue
  if git cat-file -e "HEAD:${del_path}" 2>/dev/null; then
    continue   # tracked by this checkout's HEAD: a genuine local deletion
  fi
  del_entry="$(git ls-tree "$BASE" -- "$del_path" 2>/dev/null || true)"
  del_mode="$(printf '%s' "$del_entry" | awk '{print $1}')"
  del_sha="$(printf '%s' "$del_entry" | awk '{print $3}')"
  [ -n "$del_sha" ] || continue
  git update-index --add --cacheinfo "$del_mode,$del_sha,$del_path"
  RESTORED_DELETIONS=$((RESTORED_DELETIONS + 1))
done <<EOF
$STAGED_DELETIONS
EOF

# --- AC3: refuse binary blobs and backup artifacts in the STAGED set -----------
# The check runs against what would be COMMITTED, not against the working tree:
# a path that is merely present on disk must not fail the roll-up.
STAGED_PATHS="$(git diff --cached --name-only --diff-filter=d "$BASE")"

JUNK_RE='(\.bak([.-]|$))|(\.tar(\.gz)?$)|(\.tgz$)|(\.zip$)|(\.gz$)|(^|/)\.worktree-dirty-backup/'
STAGED_JUNK="$(printf '%s\n' "$STAGED_PATHS" | grep -E "$JUNK_RE" || true)"
if [ -n "$STAGED_JUNK" ]; then
  fail "roll-up staged backup/binary artifact(s) - refusing to commit:
$(printf '%s\n' "$STAGED_JUNK" | sed -n '1,10p')"
fi

# Binary blobs are refused too. `media/` is the one intended binary content
# directory (images); everything else in the roll-up stays text.
STAGED_BINARIES="$(git diff --cached --numstat --diff-filter=d "$BASE" \
  | awk -F'\t' '$1=="-" && $2=="-" && $3 !~ /^media\// {print $3}' || true)"
if [ -n "$STAGED_BINARIES" ]; then
  fail "roll-up staged binary blob(s) - refusing to commit:
$(printf '%s\n' "$STAGED_BINARIES" | sed -n '1,10p')"
fi
# --- COVERAGE CHECK (Quinn's review note on PR #1362) -------------------------
# "Make the coverage claim a check rather than an assertion. After staging,
#  compare the staged set against the tracked-and-modified set in the workspace
#  repo and fail the run, naming any path that is neither staged nor matched by
#  a named exclusion." Without this, a tracked file that changed but fell
#  outside the allow-list is omitted SILENTLY: no error, no failed run, no line
#  in the output - the first edit to agents/rowan/MEMORY.md simply never
#  appears in that week's roll-up commit.
#
# The baseline is what THIS CHECKOUT tracks (TMP_LOCAL_TRACKED), not
# origin/main: a path origin/main tracks but this checkout has not received yet
# has not been changed here and is not the roll-up's business.
git diff --name-only "$BASE" | sort > "$TMP_ALL_INDEX"
comm -12 "$TMP_ALL_INDEX" "$TMP_LOCAL_TRACKED" > "$TMP_COVERED"
git diff --cached --name-only --diff-filter=d "$BASE" | sort > "$TMP_STAGED_SORTED"
comm -23 "$TMP_COVERED" "$TMP_STAGED_SORTED" > "$TMP_UNCOVERED"

if [ -s "$TMP_UNCOVERED" ]; then
  # A leftover is acceptable ONLY when a named exclusion rule matches it (the
  # junk rules) or when it lives inside a gitignored directory (git refuses to
  # stage it at all). Everything else fails the run and is named.
  git ls-files -z -- "${EXCLUDE_PATHS[@]}" | tr '\0' '\n' | sort > "$TMP_NOT_JUNK"
  UNCOVERED_LIVE=""
  while IFS= read -r up; do
    [ -n "$up" ] || continue
    if ! grep -qxF "$up" "$TMP_NOT_JUNK"; then
      continue   # matched by a named junk rule
    fi
    if git check-ignore --no-index -q -- "$up"; then
      continue   # inside a gitignored directory: git refuses to stage it
    fi
    UNCOVERED_LIVE="${UNCOVERED_LIVE}${up}"$'\n'
  done < "$TMP_UNCOVERED"
  if [ -n "$UNCOVERED_LIVE" ]; then
    fail "roll-up did not stage tracked file(s) that changed and are not covered by a named exclusion - refusing to commit:
$(printf '%s' "$UNCOVERED_LIVE" | sed -n '1,10p')"
  fi
fi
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
STAGED_COUNT="$(printf '%s\n' "$STAGED_PATHS" | grep -c . || true)"
echo "rollup_workspace.sh: staged ${STAGED_COUNT} path(s) in the roll-up commit:"
printf '%s\n' "$STAGED_PATHS" | grep . | sed -n '1,100p' | sed 's/^/  staged: /' 
echo "rollup_workspace.sh: base ${BASE} -> commit ${COMMIT}"
echo "rollup_workspace.sh: daily memory ${MEM_REL} ${PRE_SIZE} B -> ${POST_SIZE} B, anchors preserved"
echo "rollup_workspace.sh: coverage ${STAGED_COUNT} staged / $(grep -c . "$TMP_COVERED") tracked-and-changed path(s); ${RESTORED_DELETIONS} not-yet-arrived deletion(s) restored"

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
