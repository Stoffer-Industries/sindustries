#!/usr/bin/env bash
# Regression test for the reviewer capability + domain check.
#
# The headline case is the #1335 shape: a read-only reviewer and a content
# reviewer requested on an ops/tasks-api change. Both were accepted by
# `gh pr create` and both were useless - read cannot satisfy the merge gate and
# content is not domain-relevant to the ops skills.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)"
script="${repo_root}/agents/skills/dev/pr-open/scripts/assert-reviewer-capability.py"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

cat > "${tmp_dir}/gh" <<'EOF'
#!/usr/bin/env bash
# Minimal `gh` stub: answers only the collaborator-permission endpoint.
path=""
for arg in "$@"; do
  case "$arg" in
    repos/*) path="$arg" ;;
  esac
done
case "$path" in
  *"/collaborators/"*"/permission")
    login="${path#*/collaborators/}"
    login="${login%/permission}"
    perm="$(printf '%s' "${FAKE_PERMISSIONS:-}" | tr ' ' '\n' | awk -F= -v want="$login" '$1==want{print $2}')"
    [[ -n "$perm" ]] || perm="none"
    printf '%s\n' "$perm"
    exit 0
    ;;
esac
exit 1
EOF
chmod +x "${tmp_dir}/gh"

export PATH="${tmp_dir}:${PATH}"

ops_paths="${tmp_dir}/ops-paths.txt"
printf '%s\n' \
  'agents/skills/ops/tasks-create/SKILL.md' \
  'agents/skills/dev/pr-open/SKILL.md' > "${ops_paths}"

content_paths="${tmp_dir}/content-paths.txt"
printf '%s\n' 'apps/content/weekly/post.md' > "${content_paths}"

expect_fail() {
  local label="$1"
  shift
  if "$@" > "${tmp_dir}/out" 2>&1; then
    echo "expected failure: ${label}" >&2
    cat "${tmp_dir}/out" >&2
    exit 1
  fi
}

expect_pass() {
  local label="$1"
  shift
  if ! "$@" > "${tmp_dir}/out" 2>&1; then
    echo "expected success: ${label}" >&2
    cat "${tmp_dir}/out" >&2
    exit 1
  fi
}

assert_output() {
  local needle="$1"
  if ! grep -q -- "${needle}" "${tmp_dir}/out"; then
    echo "expected the refusal to name: ${needle}" >&2
    cat "${tmp_dir}/out" >&2
    exit 1
  fi
}

# --- 1. The standard ops flow passes: quinnstoffer is blocking, admin, ops domain.
export FAKE_PERMISSIONS="quinnstoffer=admin rowanstoffer=write ivystoffer=write ashstoffer=read Stoff81=admin loxstoffer=read"
expect_pass "quinnstoffer on an ops change" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer quinnstoffer \
    --paths-file "${ops_paths}" --opener rowanstoffer

# --- 2. A read-only reviewer alone can never satisfy the merge gate.
expect_fail "ashstoffer as the only reviewer" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer ashstoffer \
    --paths-file "${ops_paths}" --opener rowanstoffer
assert_output "no permission-capable"

# --- 3. A registered BLOCKING reviewer whose live permission dropped to read.
export FAKE_PERMISSIONS="quinnstoffer=admin rowanstoffer=write ivystoffer=read ashstoffer=read Stoff81=admin loxstoffer=read"
expect_fail "a blocking reviewer downgraded to read" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer ivystoffer \
    --paths-file "${content_paths}" --opener rowanstoffer
assert_output "ivystoffer"
assert_output "write"

# --- 4. The #1335 shape: read-only + content reviewers on an ops change.
export FAKE_PERMISSIONS="quinnstoffer=admin rowanstoffer=write ivystoffer=write ashstoffer=read Stoff81=admin loxstoffer=read"
expect_fail "the #1335 reviewer set on an ops change" \
  python3 "${script}" --repo Stoffer-Industries/sindustries \
    --reviewer Stoff81 --reviewer ashstoffer --reviewer ivystoffer \
    --paths-file "${ops_paths}" --opener rowanstoffer
assert_output "ivystoffer"
assert_output "no domain relevance"
assert_output "no permission-capable"

# --- 5. Domain relevance cuts both ways: a content reviewer on a content change is fine.
expect_pass "ivystoffer on a content change" \
  python3 "${script}" --repo Stoffer-Industries/sindustries \
    --reviewer quinnstoffer --reviewer ivystoffer \
    --paths-file "${content_paths}" --opener rowanstoffer

# --- 6. The opener cannot be its own reviewer.
expect_fail "opener as reviewer" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer quinnstoffer \
    --paths-file "${ops_paths}" --opener quinnstoffer
assert_output "opener"

# --- 7. An unregistered login is refused rather than silently accepted.
expect_fail "unregistered reviewer" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer somelogin \
    --paths-file "${ops_paths}" --opener rowanstoffer
assert_output "not a registered reviewer"

# --- 8. A registered reviewer who is not a collaborator at all is refused.
export FAKE_PERMISSIONS="quinnstoffer=admin rowanstoffer=write ivystoffer=write ashstoffer=read Stoff81=admin"
expect_fail "a reviewer with no repo permission" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer loxstoffer \
    --paths-file "${ops_paths}" --opener rowanstoffer
assert_output "loxstoffer"

# --- 9. An EMPTY changed-paths file is refused, not skipped.
# The domain axis has nothing to check against, so no reviewer can be shown to
# be domain-relevant. Skipping the check here would let the #1335 shape (a
# content reviewer on an ops change) through the gate that exists to stop it.
empty_paths="${tmp_dir}/empty-paths.txt"
: > "${empty_paths}"
export FAKE_PERMISSIONS="quinnstoffer=admin rowanstoffer=write ivystoffer=write ashstoffer=read Stoff81=admin loxstoffer=read"
expect_fail "an empty changed-paths file" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer quinnstoffer \
    --paths-file "${empty_paths}" --opener rowanstoffer
assert_output "contains no changed path"
assert_output "domain relevance cannot be verified"

# --- 10. NO changed paths at all is refused too.
expect_fail "no changed paths supplied" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer quinnstoffer \
    --opener rowanstoffer
assert_output "no changed paths were supplied"

# --- 11. A visibility-only reviewer set with no changed paths is still refused:
# the gate needs a blocking reviewer it can prove is domain-relevant.
expect_fail "a visibility-only reviewer set with no changed paths" \
  python3 "${script}" --repo Stoffer-Industries/sindustries --reviewer Stoff81 \
    --paths-file "${empty_paths}" --opener rowanstoffer
assert_output "domain relevance cannot be verified"

echo "assert-reviewer-capability tests passed"
