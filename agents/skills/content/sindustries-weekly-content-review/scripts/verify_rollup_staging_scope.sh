#!/usr/bin/env bash
#
# verify_rollup_staging_scope.sh - proves the roll-up's staging scope (task 3ebd08dc).
#
# The weekly workspace roll-up used to run `git add --all` inside the SHARED
# checkout, so every untracked scratch file, binary tarball and .bak copy in the
# shared tree landed in the roll-up commit (live payload: workspace#124, 826
# changed files). This script proves the replacement behaviour on throwaway
# workspaces - it never touches the shared checkout.
#
# Legs:
#   1/4  the allow-list stages the INTENDED content and leaves the #124 payload
#         shapes unstaged: .worktree-dirty-backup/**, agent scratch scripts,
#         *.bak-*, *.tar.gz
#   2/4  a binary blob that reaches the STAGED set fails the run and NAMES the
#         offending path instead of committing it
#   3/4  the roll-up builds on the REMOTE ref, not on a stale local ref
#   4/4  tracked content that falls OUTSIDE the allow-list still rolls up
#         (content stays IN), a tracked junk file is refused BY NAME, and an
#         untracked scratch file next to agent content is not swept in
#
# Usage: verify_rollup_staging_scope.sh
# Exit codes: 0 all legs pass, 1 a leg failed

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROLLUP="${SCRIPT_DIR}/rollup_workspace.sh"
TMP_ROOT="$(mktemp -d -t rollup-staging-scope.XXXXXX)"
trap 'rm -rf "$TMP_ROOT"' EXIT

[ -x "$ROLLUP" ] || { echo "verify_rollup_staging_scope.sh: FAIL: rollup script not found: $ROLLUP" >&2; exit 1; }

PASSED=0
FAILED=0
ok()  { echo "PASS  $*"; PASSED=$((PASSED + 1)); }
bad() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); }

# A fixture workspace with the intended roll-up content already tracked.
make_workspace() {
  local ws="$1"
  mkdir -p "$ws"
  (
    cd "$ws"
    git init -q -b main .
    git config user.email "rowan@stoffer.industries"
    git config user.name "Rowan"
    mkdir -p docs memory agents/rowan/memory agents/ash/memory skills/demo infra scripts/infra
    printf 'doc\n'      > docs/state-of-the-nation.md
    printf 'note\n'     > memory/2026-01-01.md
    printf 'note\n'     > agents/rowan/memory/2026-01-01.md
    printf 'skill\n'    > skills/demo/SKILL.md
    printf 'runbook\n'  > infra/runbook.md
    git add -A
    git commit -qm "fixture base"
    # intended changes
    printf 'changed\n' >> docs/state-of-the-nation.md
    printf 'changed\n' >> memory/2026-01-01.md
    printf 'changed\n' >> agents/rowan/memory/2026-01-01.md
    printf 'changed\n' >> skills/demo/SKILL.md
  )
}

staged_paths() { printf '%s\n' "$1" | sed -n 's/^  staged: //p'; }

is_staged() {
  staged_paths "$1" | grep -qxF "$2"
}

# ---------------------------------------------------------------------- leg 1/4
echo "== leg 1/4: allow-list stages intended content, leaves the #124 junk unstaged =="
WS1="$TMP_ROOT/leg1"
make_workspace "$WS1"
(
  cd "$WS1"
  # the #124 payload shapes
  printf 'scratch\n' > agents/ash/q284.py
  printf 'scratch\n' > agents/rowan/tmp_task_desc.py
  printf 'scratch\n' > agents/ash/memory/2026-12-23.md.bak-p302
  printf 'scratch\n' > memory/2026-01-01.md.bak
  printf 'scratch\n' > scripts/infra/lox_daily_health_check_security.sh.bak.2026-09-09-1035
  mkdir -p .worktree-dirty-backup/rowan-cloud-staging-output
  head -c 1024 /dev/urandom > .worktree-dirty-backup/rowan-cloud-staging-output/dirty-state.tar.gz
)
if OUT1="$(bash "$ROLLUP" --workspace "$WS1" --date 2026-01-01 --dry-run --no-push 2>&1)"; then
  RC1=0
else
  RC1=$?
fi
if [ "$RC1" -ne 0 ]; then
  bad "leg 1/4: the roll-up failed on a fixture workspace (exit $RC1)"
  printf '%s\n' "$OUT1" | sed -n '1,20p'
else
  ok "leg 1/4: the roll-up completed on the fixture workspace"
fi

for want in docs/state-of-the-nation.md memory/2026-01-01.md agents/rowan/memory/2026-01-01.md skills/demo/SKILL.md; do
  if is_staged "$OUT1" "$want"; then
    ok "leg 1/4: intended content staged: $want"
  else
    bad "leg 1/4: intended content NOT staged: $want"
  fi
done

for junk in agents/ash/q284.py agents/rowan/tmp_task_desc.py agents/ash/memory/2026-12-23.md.bak-p302 \
             memory/2026-01-01.md.bak scripts/infra/lox_daily_health_check_security.sh.bak.2026-09-09-1035 \
             .worktree-dirty-backup/rowan-cloud-staging-output/dirty-state.tar.gz; do
  if is_staged "$OUT1" "$junk"; then
    bad "leg 1/4: junk WAS staged: $junk"
  else
    ok "leg 1/4: junk left unstaged: $junk"
  fi
done

# ---------------------------------------------------------------------- leg 2/4
echo "== leg 2/4: a staged binary blob fails the run and names the path =="
WS2="$TMP_ROOT/leg2"
make_workspace "$WS2"
(
  cd "$WS2"
  printf 'PK\003\004\000binary payload\000\000' > skills/demo/fixture.bin
)
if OUT2="$(bash "$ROLLUP" --workspace "$WS2" --date 2026-01-01 --dry-run --no-push 2>&1)"; then
  RC2=0
else
  RC2=$?
fi
if [ "$RC2" -eq 0 ]; then
  bad "leg 2/4: the roll-up committed a binary blob instead of refusing it"
elif printf '%s\n' "$OUT2" | grep -q "skills/demo/fixture.bin"; then
  ok "leg 2/4: the run failed loudly and named the offending path"
else
  bad "leg 2/4: the run failed but did not name the offending path"
  printf '%s\n' "$OUT2" | sed -n '1,20p'
fi

# ---------------------------------------------------------------------- leg 3/4
echo "== leg 3/4: the roll-up base is the REMOTE ref, not a stale local ref =="
WS3="$TMP_ROOT/leg3"
make_workspace "$WS3"
ORIGIN="$TMP_ROOT/origin.git"
git init -q --bare "$ORIGIN"
BRANCH="chore/weekly-rollup-2026-01-01"
(
  cd "$WS3"
  git remote add origin "$ORIGIN"
  git branch "$BRANCH"
  git push -q origin "$BRANCH:refs/heads/$BRANCH"
  # the "merged" remote tip: a newer commit on the same branch
  git commit -q --allow-empty -m "merged tip"
  git push -q origin "HEAD:refs/heads/$BRANCH"
  REMOTE_TIP="$(git rev-parse HEAD)"
  # the stale local ref a previous run left behind
  git branch -f "$BRANCH" "$(git rev-parse HEAD~1)"
  STALE_TIP="$(git rev-parse "refs/heads/$BRANCH")"
  if OUT3="$(bash "$ROLLUP" --workspace "$WS3" --date 2026-01-01 --dry-run --no-push 2>&1)"; then
    RC3=0
  else
    RC3=$?
  fi
  BASE_LINE="$(printf '%s\n' "$OUT3" | grep -E 'base [0-9a-f]{7,40} -> commit' | sed -n '1p')"
  USED_BASE="$(printf '%s\n' "$BASE_LINE" | sed -n 's/.*base \([0-9a-f]*\) ->.*/\1/p')"
  if [ "$RC3" -ne 0 ]; then
    bad "leg 3/4: the roll-up failed on the fixture workspace (exit $RC3)"
    printf '%s\n' "$OUT3" | sed -n '1,20p'
  elif [ "$USED_BASE" = "$REMOTE_TIP" ]; then
    ok "leg 3/4: the base is the remote ref ($REMOTE_TIP), the stale local tip ($STALE_TIP) is ignored"
  elif [ "$USED_BASE" = "$STALE_TIP" ]; then
    bad "leg 3/4: the base is the STALE local ref ($STALE_TIP)"
  else
    bad "leg 3/4: unexpected base '$USED_BASE' (remote $REMOTE_TIP, local $STALE_TIP)"
  fi
)

# ---------------------------------------------------------------------- leg 4/4
echo "== leg 4/4: tracked content outside the allow-list still rolls up =="
WS4="$TMP_ROOT/leg4"
make_workspace "$WS4"
(
  cd "$WS4"
  # Tracked content that the OLD allow-list omitted entirely: an agent's
  # long-term memory, one of Lox's heartbeat instruments, Rowan's dispatch
  # scripts and the `.agents/` copy of the skills. Quinn's review on PR #1362
  # measured 126 such files silently dropped.
  mkdir -p agents/lox/tools/heartbeat agents/rowan/scripts .agents/skills/neon
  printf 'memory\n'   > agents/rowan/MEMORY.md
  printf 'instrument\n' > agents/lox/tools/heartbeat/ledger309.py
  printf 'script\n'   > agents/rowan/scripts/0626a7b6-billing-check.sh
  printf 'skill\n'    > .agents/skills/neon/SKILL.md
  # a TRACKED junk file that must be refused BY NAME
  printf 'scratch\n'  > agents/ash/q284.py
  git add -A
  git commit -qm "fixture base 2"
  # all of them change
  printf 'changed\n' >> agents/rowan/MEMORY.md
  printf 'changed\n' >> agents/lox/tools/heartbeat/ledger309.py
  printf 'changed\n' >> agents/rowan/scripts/0626a7b6-billing-check.sh
  printf 'changed\n' >> .agents/skills/neon/SKILL.md
  printf 'changed\n' >> agents/ash/q284.py
  # an UNTRACKED scratch file dropped next to the agent content
  printf 'scratch\n' > agents/rowan/tmp_task_desc.py
)
if OUT4="$(bash "$ROLLUP" --workspace "$WS4" --date 2026-01-01 --dry-run --no-push 2>&1)"; then
  RC4=0
else
  RC4=$?
fi
if [ "$RC4" -ne 0 ]; then
  bad "leg 4/4: the roll-up failed on the fixture workspace (exit $RC4)"
  printf '%s\n' "$OUT4" | sed -n '1,20p'
else
  ok "leg 4/4: the roll-up completed on the fixture workspace"
fi

for want in agents/rowan/MEMORY.md agents/lox/tools/heartbeat/ledger309.py \
            agents/rowan/scripts/0626a7b6-billing-check.sh .agents/skills/neon/SKILL.md; do
  if is_staged "$OUT4" "$want"; then
    ok "leg 4/4: tracked content outside the old allow-list IS carried: $want"
  else
    bad "leg 4/4: tracked content outside the old allow-list was DROPPED: $want"
  fi
done

if is_staged "$OUT4" "agents/ash/q284.py"; then
  bad "leg 4/4: the tracked junk file was NOT refused by name: agents/ash/q284.py"
else
  ok "leg 4/4: the tracked junk file is refused by name: agents/ash/q284.py"
fi

if is_staged "$OUT4" "agents/rowan/tmp_task_desc.py"; then
  bad "leg 4/4: an untracked scratch file was swept into the roll-up"
else
  ok "leg 4/4: an untracked scratch file next to agent content is not swept in"
fi

echo
echo "verify_rollup_staging_scope.sh: ${PASSED} passed, ${FAILED} failed"
[ "$FAILED" -eq 0 ] || exit 1
exit 0
