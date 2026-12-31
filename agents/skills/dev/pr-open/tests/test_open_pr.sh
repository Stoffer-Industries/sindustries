#!/usr/bin/env bash
# Regression test for open-pr.sh, the single sanctioned PR-create entry point.
#
# Every step of open-pr.sh must fail CLOSED. The case this file exists for is
# the changed-path resolution: the old script resolved it with
#
#     git diff ... > f || git diff ... > f || true
#
# so when both diffs failed the file was left EMPTY, the domain axis was
# skipped, and a PR whose reviewer set could not reach the merge gate was
# opened anyway - the #1335 shape walking straight through the gate that
# exists to stop it. The second case is the postcondition: the script used to
# print "refusing to leave PR open" while leaving the PR open.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)"
script="${repo_root}/agents/skills/dev/pr-open/scripts/open-pr.sh"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

cat > "${tmp_dir}/gh" <<'EOF'
#!/usr/bin/env bash
# Minimal `gh` stub. It records every write it was asked to make so the test
# can assert that no PR was created (or that it was closed).
log="${FAKE_GH_LOG:?}"
path=""
sub=""
prev=""
for arg in "$@"; do
  case "${arg}" in
    api)
      sub="api"
      ;;
    pr)
      sub="pr"
      ;;
    user)
      sub="user"
      ;;
    collaborators/*) path="${arg}" ;;
    repos/*) path="${arg}" ;;
  esac
  if [[ "${prev}" == "repos" ]]; then
    path="${arg}"
  fi
  prev="${arg}"
done

case "${sub}" in
  user)
    printf '%s\n' "${FAKE_GH_LOGIN:-rowanstoffer}"
    exit 0
    ;;
esac

case "${path}" in
  *"/collaborators/"*"/permission")
    login="${path#*/collaborators/}"
    login="${login%/permission}"
    perm="$(printf '%s' "${FAKE_PERMISSIONS:-}" | tr ' ' '\n' | awk -F= -v want="$login" '$1==want{print $2}')"
    [[ -n "$perm" ]] || perm="none"
    printf '%s\n' "${perm}"
    exit 0
    ;;
  *"/requested_reviewers")
    printf '%s\n' "${FAKE_REQUESTED_REVIEWERS:-1}"
    exit 0
    ;;
esac

# `gh pr create` / `gh pr close`.
if [[ "${sub}" == "pr" ]]; then
  action=""
  prev=""
  for arg in "$@"; do
    if [[ "${prev}" == "pr" ]]; then
      action="${arg}"
      break
    fi
    prev="${arg}"
  done
  printf '%s\n' "${action}" >> "${log}"
  if [[ "${action}" == "create" ]]; then
    printf 'https://github.com/Stoffer-Industries/sindustries/pull/9999\n'
  fi
  exit 0
fi

exit 1
EOF
chmod +x "${tmp_dir}/gh"

export PATH="${tmp_dir}:${PATH}"
export FAKE_PERMISSIONS="quinnstoffer=admin rowanstoffer=write Stoff81=admin"
export FAKE_GH_LOGIN=rowanstoffer
export FAKE_GH_LOG="${tmp_dir}/gh.log"
: > "${FAKE_GH_LOG}"

body_file="${tmp_dir}/body.md"
printf '## Summary\n\nA test body.\n' > "${body_file}"

ops_paths="${tmp_dir}/ops-paths.txt"
printf '%s\n' 'agents/skills/dev/pr-open/SKILL.md' > "${ops_paths}"

empty_paths="${tmp_dir}/empty-paths.txt"
: > "${empty_paths}"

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

assert_no_pr_created() {
  if grep -q -- '^create$' "${FAKE_GH_LOG}" 2>/dev/null; then
    echo "expected NO PR to be created" >&2
    cat "${FAKE_GH_LOG}" >&2
    exit 1
  fi
}

# --- 1. An unresolvable changed-path set is refused, and the failed
# resolutions are NAMED. No PR may be created.
not_a_repo="${tmp_dir}/not-a-repo"
mkdir -p "${not_a_repo}"
expect_fail "an unresolvable changed-path set" \
  env -C "${not_a_repo}" "${script}" \
    --repo Stoffer-Industries/sindustries --opener rowanstoffer \
    --title "test" --body-file "${body_file}" --reviewer quinnstoffer
assert_output "could not resolve the changed paths"
assert_output 'origin/main...HEAD'
assert_no_pr_created

# --- 2. An EMPTY supplied changed-paths file is refused too.
expect_fail "an empty supplied changed-paths file" \
  env -C "${not_a_repo}" "${script}" \
    --repo Stoffer-Industries/sindustries --opener rowanstoffer \
    --title "test" --body-file "${body_file}" --reviewer quinnstoffer \
    --changed-paths-file "${empty_paths}"
assert_output "resolved to an EMPTY file"
assert_no_pr_created

# --- 3. The happy path still creates the PR when the changed-path set
# resolves and GitHub records the reviewer request.
expect_pass "a resolvable changed-path set" \
  env -C "${not_a_repo}" "${script}" \
    --repo Stoffer-Industries/sindustries --opener rowanstoffer \
    --title "test" --body-file "${body_file}" --reviewer quinnstoffer \
    --changed-paths-file "${ops_paths}"
assert_output "opened with 1 requested reviewer"

# --- 4. The postcondition: if GitHub records NO reviewer, the PR that was
# already created is CLOSED - the script must not merely announce the refusal
# and leave the PR open.
: > "${FAKE_GH_LOG}"
export FAKE_REQUESTED_REVIEWERS=0
expect_fail "GitHub records no requested reviewer" \
  env -C "${not_a_repo}" "${script}" \
    --repo Stoffer-Industries/sindustries --opener rowanstoffer \
    --title "test" --body-file "${body_file}" --reviewer quinnstoffer \
    --changed-paths-file "${ops_paths}"
assert_output "the PR was CLOSED"
if ! grep -q -- '^close$' "${FAKE_GH_LOG}"; then
  echo "expected the PR to be closed" >&2
  cat "${FAKE_GH_LOG}" >&2
  exit 1
fi

echo "open-pr tests passed"
