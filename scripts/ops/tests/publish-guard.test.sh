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
#   6. HOOK WIRING  the installer wires the guard into a real pre-commit
#                hook (below).
#   7. PUSH SCOPING (Quinn's 2026-12-30 review)  a new branch's first push
#                is not refused over a guarded path that lives only in the
#                remote default branch's PRIOR history, outside what this
#                push actually carries: (a) a branch with no upstream at
#                all, and (b) a branch forked from a default branch whose
#                history carries a guarded path the push itself does not.
#                Both drive guard_push() through the real pre-push stdin
#                protocol (`<local ref> <local sha> <remote ref> <remote
#                sha>`), not a manual invocation.
#   8. FAIL-CLOSED HOOK (Quinn's 2026-12-30 review)  the installed
#                pre-commit/pre-push hooks refuse, rather than warn and
#                proceed, when scripts/ops/publish-guard.sh is missing.
#   9. CREDENTIAL CONTENT (task c62e8f4e, AC3)  a staged file that carries
#                a PEM PRIVATE KEY block is refused and dropped from the
#                index, whatever its path; a certificate (public material)
#                and a file that merely mentions "PRIVATE KEY" are not.
#  10. CREDENTIAL CONTENT AT PUSH TIME  the publish-time gate refuses a
#                history whose new blobs carry a PEM private key.
#  11. MUTATION (task c62e8f4e, AC3)  the suite FAILS when the content
#                refusal is removed from the guard - the test proves the
#                defect, not just the fix.
#  12. FAIL CLOSED ON AN UNREADABLE STAGED BLOB  a staged PEM private key
#                whose blob object cannot be READ is REFUSED, not passed:
#                the guard's own contract says an unreadable path set is a
#                refusal, and the content rule must not be bypassable by
#                making the guard unable to decide.
#  13. A STAGED DELETION IS NOT AN OFFENCE  a path the diff names but the
#                index no longer carries has no content to publish, so it
#                must not be refused (the fail-closed fix must not turn
#                every ordinary deletion into a refusal).
#  14. MUTATION (the fail-closed decision)  the suite FAILS when the
#                unreadable blob is treated as clean - the test proves the
#                defect.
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

# --- 7. PUSH SCOPING (Quinn's 2026-12-30 review) ----------------------------
# Both cases drive guard_push() through the REAL pre-push stdin protocol, so
# they prove the fix end to end, not just the merge-base helper in isolation.
ZERO_SHA="0000000000000000000000000000000000000000"

# make_origin_and_clone <dir> -> a bare "origin" at <dir>/origin.git plus a
# clone at <dir>/work with that remote configured, so origin/main is a real
# remote-tracking ref (not a same-repo local branch of the same name).
make_origin_and_clone() {
  local dir="$1"
  mkdir -p "$dir/seed"
  make_repo "$dir/seed"   # make_repo already places the guard at
                           # scripts/ops/publish-guard.sh in the working tree
  printf 'root\n' >"$dir/seed/root.txt"
  # Commit the guard script itself alongside root.txt so it is part of
  # origin/main's published history - every branch cloned/forked from
  # origin/main (below) needs it on disk to run `--push` against.
  git -C "$dir/seed" add root.txt scripts/ops/publish-guard.sh
  git -C "$dir/seed" commit --quiet -m "root commit (includes publish guard)"
  git -C "$dir/seed" branch -m main
  git clone --quiet --bare "$dir/seed" "$dir/origin.git"
  git clone --quiet "$dir/origin.git" "$dir/work"
  # Per-repo config is NOT carried by clone, and CI runners have no global
  # git identity configured (unlike a developer workstation) - every clone
  # used for a commit needs its own identity set explicitly.
  git -C "$dir/work" config user.email "publish-guard-test@example.invalid"
  git -C "$dir/work" config user.name "publish-guard test"
  git -C "$dir/work" config commit.gpgsign false
}

# 7a. A branch with NO upstream, forked from a CLEAN origin/main: the first
#     push of a brand-new branch must not be refused just because it has no
#     upstream yet.
REPO_DIR="$WORK_DIR/push-scope-no-upstream"
make_origin_and_clone "$REPO_DIR"
WORK="$REPO_DIR/work"
git -C "$WORK" checkout --quiet -b feature-clean
printf 'feature\n' >"$WORK/feature.txt"
git -C "$WORK" add feature.txt
git -C "$WORK" commit --quiet -m "clean feature commit"
LOCAL_SHA="$(git -C "$WORK" rev-parse HEAD)"
if git -C "$WORK" rev-parse --verify --quiet '@{upstream}' >/dev/null 2>&1; then
  check; fail "push-scope: feature-clean unexpectedly has an upstream already"
else
  check; pass "push-scope: feature-clean has no upstream (the condition under test)"
fi
if (cd "$WORK" && printf 'refs/heads/feature-clean %s refs/heads/feature-clean %s\n' "$LOCAL_SHA" "$ZERO_SHA" | bash scripts/ops/publish-guard.sh --push >/dev/null 2>&1); then
  check
  pass "push-scope: a no-upstream branch with no guarded content is not refused"
else
  check
  fail "push-scope: a no-upstream branch with no guarded content was refused"
fi

# 7b. A branch whose HISTORY (via its origin/main fork point) carries a
#     guarded path that the push itself does not carry: scoping to the
#     merge-base must exclude that pre-existing offender, not re-flag it on
#     every push of every descendant branch.
REPO_DIR="$WORK_DIR/push-scope-dirty-history"
make_origin_and_clone "$REPO_DIR"
SEED="$REPO_DIR/seed"
mkdir -p "$SEED/memory"
printf 'journal\n' >"$SEED/memory/2026-12-11.md"
git -C "$SEED" add -f memory/2026-12-11.md
git -C "$SEED" commit --quiet -m "accidental memory commit (already on origin/main)"
git -C "$SEED" push --quiet "$REPO_DIR/origin.git" main
WORK="$REPO_DIR/work"
git -C "$WORK" fetch --quiet origin
git -C "$WORK" checkout --quiet -b feature-on-dirty-main origin/main
printf 'feature\n' >"$WORK/feature2.txt"
git -C "$WORK" add feature2.txt
git -C "$WORK" commit --quiet -m "clean feature commit on top of dirty main"
LOCAL_SHA="$(git -C "$WORK" rev-parse HEAD)"
if (cd "$WORK" && printf 'refs/heads/feature-on-dirty-main %s refs/heads/feature-on-dirty-main %s\n' "$LOCAL_SHA" "$ZERO_SHA" | bash scripts/ops/publish-guard.sh --push >/dev/null 2>&1); then
  check
  pass "push-scope: a clean branch is not refused for a guarded path already on origin/main before the fork point"
else
  check
  fail "push-scope: a clean branch was refused for history it does not itself carry"
fi
# Sanity: the SAME guarded path, if it were part of THIS push, must still be
# refused — scoping must not have quietly disabled the control entirely.
mkdir -p "$WORK/.openclaw/tmp"
printf 'scratch\n' >"$WORK/.openclaw/tmp/x"
git -C "$WORK" add -f .openclaw/tmp/x
git -C "$WORK" commit --quiet -m "commit that carries scratch on the feature branch"
LOCAL_SHA2="$(git -C "$WORK" rev-parse HEAD)"
if (cd "$WORK" && printf 'refs/heads/feature-on-dirty-main %s refs/heads/feature-on-dirty-main %s\n' "$LOCAL_SHA2" "$ZERO_SHA" | bash scripts/ops/publish-guard.sh --push >/dev/null 2>&1); then
  check
  fail "push-scope: a guarded path that IS part of this push was not refused"
else
  check
  pass "push-scope: a guarded path that is part of this push is still refused"
fi

# --- 8. FAIL-CLOSED HOOK (Quinn's 2026-12-30 review) ------------------------
# install-hooks.sh itself refuses to INSTALL a hook when the guard script is
# absent (see the CONFIG_PATH/ENTRYPOINT/PUBLISH_GUARD checks above), so the
# realistic fail-open case is a checkout whose hooks were installed WHILE the
# guard existed, and the guard file is later removed (deleted, or a branch
# checkout that predates it) while the installed hook remains. The installed
# pre-commit hook must REFUSE in that case, not warn on stderr and proceed.
REPO="$WORK_DIR/fail-open-regression"
mkdir -p "$REPO/infra/cloud/scripts" "$REPO/scripts/ops"
git -C "$REPO" init --quiet
git -C "$REPO" config user.email "publish-guard-test@example.invalid"
git -C "$REPO" config user.name "publish-guard test"
git -C "$REPO" config commit.gpgsign false
printf '[extend]\nuseDefault = true\n' >"$REPO/.gitleaks.toml"
cat >"$REPO/infra/cloud/scripts/run-secret-scan.sh" <<'SCAN'
#!/usr/bin/env bash
echo "stub secret scan: clean"
exit 0
SCAN
chmod +x "$REPO/infra/cloud/scripts/run-secret-scan.sh"
cp "$GUARD_SOURCE" "$REPO/scripts/ops/publish-guard.sh"
chmod +x "$REPO/scripts/ops/publish-guard.sh"
cp "$REPO_ROOT/scripts/install-hooks.sh" "$REPO/install-hooks.sh"
STUB_BIN2="$WORK_DIR/stub-bin-2"
mkdir -p "$STUB_BIN2"
cat >"$STUB_BIN2/gitleaks" <<'STUB'
#!/usr/bin/env bash
echo "gitleaks version 0.0.0-stub"
exit 0
STUB
chmod +x "$STUB_BIN2/gitleaks"
if (cd "$REPO" && PATH="$STUB_BIN2:$PATH" bash install-hooks.sh >/dev/null 2>&1); then
  check; pass "fail-closed-hook: the installer ran while the guard script was present"
else
  check; fail "fail-closed-hook: the installer unexpectedly failed with the guard script present"
fi
# Now remove the guard AFTER installation - the installed hook stays in place.
rm -f "$REPO/scripts/ops/publish-guard.sh"
printf 'ordinary\n' >"$REPO/ordinary.txt"
git -C "$REPO" add ordinary.txt
if (cd "$REPO" && git commit --quiet -m "should be refused" >/dev/null 2>&1); then
  check
  fail "fail-closed-hook: the pre-commit hook let a commit through after the guard script was removed (fail-OPEN regression)"
else
  check
  pass "fail-closed-hook: the pre-commit hook refuses once the guard script is gone (fail closed)"
fi
if [ "$(staged_paths "$REPO")" = "ordinary.txt" ]; then
  check
  pass "fail-closed-hook: the refused commit left the index untouched (no guard was run to decide what to drop)"
else
  check
  fail "fail-closed-hook: the index changed unexpectedly on a refused commit: $(staged_paths "$REPO")"
fi

# --- 9. CREDENTIAL CONTENT (task c62e8f4e, AC3) ------------------------------
# A path rule cannot see a credential. The 2026-12-15 publication commit
# (605305c5) carried a LIVE depot TLS private keypair into this PUBLIC repo;
# the key can be committed under ANY path, with ANY name, in ANY file type.
# So the guard scans the CONTENT that is about to be published.
#
# The PEM marker is assembled from two halves ON PURPOSE: this repo's own
# sources must not contain a complete private-key marker, or the guard would
# refuse the repo's own sources (and the test would refuse itself).
pem_private_key_block() {
  printf -- '%s%s\n' '-----BEGIN ' 'RSA PRIVATE KEY-----'
  printf -- '%s\n' 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ=='
  printf -- '%s\n' '-----END RSA PRIVATE KEY-----'
}

REPO="$WORK_DIR/credential-content"
make_repo "$REPO"
mkdir -p "$REPO/config" "$REPO/public"
printf 'base\n' >"$REPO/base.txt"
git -C "$REPO" add base.txt
git -C "$REPO" commit --quiet -m "base commit"

# (a) a private key under an ORDINARY path: refused, and dropped.
pem_private_key_block >"$REPO/config/tls-material.txt"
git -C "$REPO" add config/tls-material.txt
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1); then
  check
  fail "credential-content: a staged file carrying a PEM private key was NOT refused"
else
  check
  pass "credential-content: a staged file carrying a PEM private key is refused"
fi
if [ -z "$(staged_paths "$REPO")" ]; then
  check
  pass "credential-content: the refused file was dropped from the index"
else
  check
  fail "credential-content: the refused file was not dropped from the index: $(staged_paths "$REPO")"
fi

# (b) a CERTIFICATE is public material (the depot CA is published next to its
# key): refusing it would refuse the public half of a keypair.
printf -- '%s%s\n' '-----BEGIN ' 'CERTIFICATE-----' >"$REPO/public/cert.pem"
git -C "$REPO" add public/cert.pem
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1); then
  check
  pass "credential-content: a staged certificate is not refused"
else
  check
  fail "credential-content: a staged certificate was refused"
fi
git -C "$REPO" reset --quiet HEAD -- public/cert.pem 2>/dev/null || true

# (c) the words alone are not a credential.
printf 'the PRIVATE KEY lives in the secret store\n' >"$REPO/notes.md"
git -C "$REPO" add notes.md
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1); then
  check
  pass "credential-content: a file that merely mentions PRIVATE KEY is not refused"
else
  check
  fail "credential-content: a file that merely mentions PRIVATE KEY was refused"
fi

# --- 10. CREDENTIAL CONTENT AT PUSH TIME ------------------------------------
# The commit-time gate is the one a developer sees. The publish-time gate is
# the one that holds on a checkout whose hooks were never installed, so the
# content rule has to be in both.
REPO="$WORK_DIR/credential-push"
make_repo "$REPO"
printf 'clean\n' >"$REPO/clean.txt"
git -C "$REPO" add clean.txt
git -C "$REPO" commit --quiet -m "clean commit"
pem_private_key_block >"$REPO/deploy-notes.txt"
git -C "$REPO" add deploy-notes.txt
git -C "$REPO" commit --quiet -m "commit that carries a private key"
if (cd "$REPO" && bash scripts/ops/publish-guard.sh --push >/dev/null 2>&1); then
  check
  fail "credential-push: the publish-time gate allowed a history carrying a PEM private key"
else
  check
  pass "credential-push: the publish-time gate refuses a history carrying a PEM private key"
fi

# --- 11. MUTATION (task c62e8f4e, AC3) --------------------------------------
# "a test that FAILS when the refusal is removed" - so remove the refusal
# from a copy of the guard and prove this suite goes red without it.
if [ "${PUBLISH_GUARD_MUTATION_CHILD:-0}" != "1" ]; then
  BROKEN_GUARD="$WORK_DIR/broken-publish-guard.sh"
  sed 's|^PEM_PRIVATE_KEY_RE=.*|PEM_PRIVATE_KEY_RE="NEVER_MATCHES_ANY_PEM_BLOCK"|' "$GUARD_SOURCE" >"$BROKEN_GUARD"
  chmod +x "$BROKEN_GUARD"
  if grep -q "NEVER_MATCHES_ANY_PEM_BLOCK" "$BROKEN_GUARD"; then
    check
    pass "mutation: the content refusal was removed from the guard copy"
  else
    check
    fail "mutation: could not remove the content refusal from the guard copy"
  fi
  if PUBLISH_GUARD_SOURCE="$BROKEN_GUARD" PUBLISH_GUARD_MUTATION_CHILD=1 bash "$0" >/dev/null 2>&1; then
    check
    fail "mutation: the suite PASSED against a guard with the content refusal removed - the test does not prove the defect"
  else
    check
    pass "mutation: the suite FAILS against a guard with the content refusal removed - the test proves the defect"
  fi
fi

# --- 12. FAIL CLOSED ON AN UNREADABLE STAGED BLOB ----------------------------
# The guard's own header: "FAIL CLOSED. An unreadable or unknown path set is
# a REFUSAL, not a pass." Reading the staged blob used to fail OPEN here: any
# error from `git cat-file blob :<path>` was reported as "clean", so a staged
# PEM private key whose object could not be read (a partial clone, a gc race,
# a corrupt index) sailed straight through the commit-time gate.
REPO="$WORK_DIR/unreadable-blob"
make_repo "$REPO"
printf 'base\n' >"$REPO/base.txt"
git -C "$REPO" add base.txt
git -C "$REPO" commit --quiet -m "base commit"
pem_private_key_block >"$REPO/tls-material.txt"
UNREADABLE_OID="$(git -C "$REPO" hash-object -w tls-material.txt)"
git -C "$REPO" update-index --add --cacheinfo "100644,$UNREADABLE_OID,tls-material.txt"
# The index names the blob; the object store can no longer produce it.
rm -f "$REPO/.git/objects/${UNREADABLE_OID:0:2}/${UNREADABLE_OID:2}"
rc=0
(cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1) || rc=$?
if [ "$rc" -eq 0 ]; then
  check
  fail "fail-closed-blob: the guard PASSED a staged private key it could not read (fail open)"
else
  check
  pass "fail-closed-blob: the guard refuses a staged private key it cannot read"
fi
if [ "$rc" -eq 2 ]; then
  check
  pass "fail-closed-blob: the refusal is the fail-closed exit (2)"
else
  check
  fail "fail-closed-blob: expected the fail-closed exit 2, got $rc"
fi

# --- 13. A STAGED DELETION IS NOT AN OFFENCE ---------------------------------
# The fail-closed fix resolves the index entry first, so a path the diff names
# but the index no longer carries (a staged deletion) has no entry and no
# content. It must not be refused: refusing every deletion would block every
# ordinary commit that removes a file.
REPO="$WORK_DIR/deletion"
make_repo "$REPO"
printf 'base\n' >"$REPO/base.txt"
git -C "$REPO" add base.txt
git -C "$REPO" commit --quiet -m "base commit"
printf 'gone\n' >"$REPO/gone.txt"
git -C "$REPO" add gone.txt
git -C "$REPO" commit --quiet -m "add gone.txt"
git -C "$REPO" rm --quiet --cached gone.txt
rc=0
(cd "$REPO" && bash scripts/ops/publish-guard.sh --staged >/dev/null 2>&1) || rc=$?
if [ "$rc" -eq 0 ]; then
  check
  pass "deletion: a staged deletion is not refused"
else
  check
  fail "deletion: a staged deletion was refused (rc=$rc) - the fail-closed fix must not refuse ordinary deletions"
fi

# --- 14. MUTATION (the fail-closed decision) ---------------------------------
# Prove the new test catches the defect: revert the unreadable-blob decision
# to "clean" and the suite must go red.
if [ "${PUBLISH_GUARD_FAILCLOSED_MUTATION_CHILD:-0}" != "1" ]; then
  BROKEN_FAILCLOSED_GUARD="$WORK_DIR/broken-failclosed-publish-guard.sh"
  sed 's|return 2 # unreadable-blob: fail closed|return 1 # MUTANT: fail open|' "$GUARD_SOURCE" >"$BROKEN_FAILCLOSED_GUARD"
  chmod +x "$BROKEN_FAILCLOSED_GUARD"
  if grep -q "MUTANT: fail open" "$BROKEN_FAILCLOSED_GUARD"; then
    check
    pass "mutation-fail-closed: the fail-closed decision was reverted in the guard copy"
  else
    check
    fail "mutation-fail-closed: could not revert the fail-closed decision in the guard copy"
  fi
  if PUBLISH_GUARD_SOURCE="$BROKEN_FAILCLOSED_GUARD" PUBLISH_GUARD_MUTATION_CHILD=1 PUBLISH_GUARD_FAILCLOSED_MUTATION_CHILD=1 bash "$0" >/dev/null 2>&1; then
    check
    fail "mutation-fail-closed: the suite PASSED against a guard that fails open on an unreadable blob - the test does not prove the defect"
  else
    check
    pass "mutation-fail-closed: the suite FAILS against a guard that fails open on an unreadable blob - the test proves the defect"
  fi
fi

echo
echo "publish-guard test: $checks check(s), $failures failure(s)"
if [ "$failures" -ne 0 ]; then
  exit 1
fi
exit 0
