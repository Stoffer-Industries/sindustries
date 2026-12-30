#!/usr/bin/env bash
# Contract test for scripts/ops/publish-guard.sh (task b96af03b, AC2/AC3).
#
# The test drives the publish guard the way the publish path does:
#
#   1. CONTROL   a normal staged file is not refused and stays staged.
#   2. REFUSAL   a staged `.openclaw/tmp/x` and a staged `memory/YYYY-MM-DD.md`
#                are both dropped from the index and the commit is refused.
#   3. BLAST     the refusal drops only the guarded paths; a normal file
#                staged alongside them is untouched.
#   4. FAIL-CLOSED  an unreadable path set is a refusal, not a pass.
#   5. PUSH      the publish-time gate refuses a history that carries a
#                guarded path, and passes a clean history.
#
# Run: bash scripts/ops/tests/publish-guard.test.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
# PUBLISH_GUARD_SOURCE lets the mutation check (AC3) point this suite at a
# deliberately broken copy of the guard and prove that the suite FAILS when
# the refusal is removed. Unset, the suite tests the committed guard.
GUARD_SOURCE="${PUBLISH_GUARD_SOURCE:-$REPO_ROOT/scripts/ops/publish-guard.sh}"

if [ ! -f "$GUARD_SOURCE" ]; then
  echo "FAIL: publish guard not found at $GUARD_SOURCE" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/publish-guard-test.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

failures=0
checks=0

fail() {
  echo "FAIL: $1" >&2
  failures=$((failures + 1))
}

pass() {
  echo "ok: $1"
}

check() {
  checks=$((checks + 1))
}

# make_repo <dir> — a scratch git repository with the guard script installed.
make_repo() {
  local dir="$1"
  mkdir -p "$dir/scripts/ops"
  cp "$GUARD_SOURCE" "$dir/scripts/ops/publish-guard.sh"
  chmod +x "$dir/scripts/ops/publish-guard.sh"
  git -C "$dir" init --quiet
  git -C "$dir" config user.email "publish-guard-test@example.invalid"
  git -C "$dir" config user.name "publish-guard test"
  git -C "$dir" config commit.gpgsign false
}

# staged_paths <dir> — the paths currently in the index, one per line.
staged_paths() {
  git -C "$1" diff --cached --name-only
}

# --- 1. CONTROL -------------------------------------------------------------
REPO="$WORK_DIR/control"
make_repo "$REPO"
printf 'hello\n' >"$REPO/normal.txt"
git -C "$REPO" add normal.txt
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1); then
  check
  pass "control: a normal staged file is not refused"
else
  check
  fail "control: the guard refused a normal staged file (it must not block ordinary commits)"
fi

if [ "$(staged_paths "$REPO")" = "normal.txt" ]; then
  check
  pass "control: the normal file is still staged"
else
  check
  fail "control: the normal file was dropped from the index"
fi

# --- 2. REFUSAL -------------------------------------------------------------
REPO="$WORK_DIR/refusal"
make_repo "$REPO"
mkdir -p "$REPO/.openclaw/tmp" "$REPO/memory"
printf 'scratch\n' >"$REPO/.openclaw/tmp/x"
printf 'journal\n' >"$REPO/memory/2026-12-31.md"
git -C "$REPO" add .openclaw/tmp/x memory/2026-12-31.md
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1); then
  check
  fail "refusal: the guard allowed a guarded path to stay staged"
else
  check
  pass "refusal: the guard refused the commit"
fi

remaining="$(staged_paths "$REPO")"
if [ -z "$remaining" ]; then
  check
  pass "refusal: both guarded paths were dropped from the index"
else
  check
  fail "refusal: guarded paths are still staged: $remaining"
fi

if (cd "$REPO" && bash scripts/ops/publish-guard.sh --staged 2>&1 | grep -q "no scratch or daily-memory path is staged"); then
  check
  pass "refusal: a second run over the cleaned index passes"
else
  check
  fail "refusal: the guard did not pass over the cleaned index"
fi

# --- 3. BLAST RADIUS -------------------------------------------------------
REPO="$WORK_DIR/blast"
make_repo "$REPO"
mkdir -p "$REPO/.openclaw/tmp" "$REPO/memory"
printf 'scratch\n' >"$REPO/.openclaw/tmp/x"
printf 'journal\n' >"$REPO/memory/2026-12-31.md"
printf 'real\n' >"$REPO/keep.txt"
git -C "$REPO" add .openclaw/tmp/x memory/2026-12-31.md keep.txt
(cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1) || true
remaining="$(staged_paths "$REPO")"
if [ "$remaining" = "keep.txt" ]; then
  check
  pass "blast: only the guarded paths were dropped; the normal file survived"
else
  check
  fail "blast: expected only keep.txt to remain staged, got: $remaining"
fi

# --- 4. FAIL CLOSED ---------------------------------------------------------
# An unreadable or unknown path set is a REFUSAL, not a pass. Both probes
# below are deterministic on any host: one points GIT_DIR at a repository that
# does not exist, the other points GIT_INDEX_FILE at an index that cannot be
# read. A guard that can be bypassed by making it unable to decide is not a
# guard.
if (cd "$WORK_DIR" && GIT_DIR="$WORK_DIR/no-such-repository/.git" bash "$REPO/scripts/ops/publish-guard.sh" --staged >/dev/null 2>&1); then
  check
  fail "fail-closed: the guard passed with an unresolvable repository"
else
  check
  pass "fail-closed: an unresolvable repository is a refusal"
fi

REPO="$WORK_DIR/unreadable-index"
make_repo "$REPO"
printf 'hello\n' >"$REPO/normal.txt"
git -C "$REPO" add normal.txt
printf 'not an index\n' >"$WORK_DIR/corrupt-index"
if (cd "$REPO" && GIT_INDEX_FILE="$WORK_DIR/corrupt-index" bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1); then
  check
  fail "fail-closed: the guard passed with an unreadable index"
else
  check
  pass "fail-closed: an unreadable index is a refusal"
fi

# --- 5. PUSH GATE -----------------------------------------------------------
REPO="$WORK_DIR/push"
make_repo "$REPO"
printf 'clean\n' >"$REPO/clean.txt"
git -C "$REPO" add clean.txt
git -C "$REPO" commit --quiet -m "clean commit"
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --push >/dev/null 2>&1); then
  check
  pass "push: a clean history passes the publish-time gate"
else
  check
  fail "push: the publish-time gate refused a clean history"
fi

mkdir -p "$REPO/.openclaw/tmp"
printf 'scratch\n' >"$REPO/.openclaw/tmp/x"
git -C "$REPO" add -f .openclaw/tmp/x
git -C "$REPO" commit --quiet -m "commit that carries scratch"
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --push >/dev/null 2>&1); then
  check
  fail "push: the publish-time gate allowed a history carrying a guarded path"
else
  check
  pass "push: the publish-time gate refuses a history carrying a guarded path"
fi

# --- 6. HOOK WIRING ---------------------------------------------------------
# The installer wires the guard into the pre-commit hook. This case runs the
# real installer in a scratch repository and then commits through the hook it
# installed: a guarded path must be refused and dropped, and an ordinary
# commit must still succeed.
REPO="$WORK_DIR/hooks"
make_repo "$REPO"
mkdir -p "$REPO/infra/cloud/scripts"
printf '[extend]\nuseDefault = true\n' >"$REPO/.gitleaks.toml"
cat >"$REPO/infra/cloud/scripts/run-secret-scan.sh" <<'SCAN'
#!/usr/bin/env bash
echo "stub secret scan: clean"
exit 0
SCAN
chmod +x "$REPO/infra/cloud/scripts/run-secret-scan.sh"
cp "$REPO_ROOT/scripts/install-hooks.sh" "$REPO/install-hooks.sh"

# A stub gitleaks so the installer and the hook do not depend on the host
# having the real binary installed.
STUB_BIN="$WORK_DIR/stub-bin"
mkdir -p "$STUB_BIN"
cat >"$STUB_BIN/gitleaks" <<'STUB'
#!/usr/bin/env bash
echo "gitleaks version 0.0.0-stub"
exit 0
STUB
chmod +x "$STUB_BIN/gitleaks"

if (cd "$REPO" && PATH="$STUB_BIN:$PATH" bash install-hooks.sh >/dev/null 2>&1); then
  check
  pass "wiring: the installer ran"
else
  check
  fail "wiring: the installer failed"
fi

if [ -x "$REPO/.git/hooks/pre-commit" ] && [ -x "$REPO/.git/hooks/pre-push" ]; then
  check
  pass "wiring: the installer wrote the pre-commit and pre-push hooks"
else
  check
  fail "wiring: the installer did not write the hooks"
fi

printf 'ordinary\n' >"$REPO/ordinary.txt"
git -C "$REPO" add ordinary.txt
if (cd "$REPO" && git commit --quiet -m "ordinary commit" >/dev/null 2>&1); then
  check
  pass "wiring: an ordinary commit through the installed hook succeeds"
else
  check
  fail "wiring: the installed hook blocked an ordinary commit"
fi

mkdir -p "$REPO/.openclaw/tmp"
printf 'scratch\n' >"$REPO/.openclaw/tmp/x"
git -C "$REPO" add -f .openclaw/tmp/x
if (cd "$REPO" && git commit --quiet -m "commit carrying scratch" >/dev/null 2>&1); then
  check
  fail "wiring: the installed hook allowed a commit carrying a guarded path"
else
  check
  pass "wiring: the installed hook refuses a commit carrying a guarded path"
fi

if [ -z "$(staged_paths "$REPO")" ]; then
  check
  pass "wiring: the guarded path was dropped from the index by the hook"
else
  check
  fail "wiring: the guarded path is still staged after the refused commit"
fi

echo
echo "publish-guard test: $checks check(s), $failures failure(s)"
if [ "$failures" -ne 0 ]; then
  exit 1
fi
exit 0
