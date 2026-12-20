#!/usr/bin/env bash
# Regression guard for agents/lib/gog-cli.sh and
# agents/lib/gog-with-direct-egress.sh (2026-10-26).
#
# Background: `gog` (Google Workspace CLI) is a cgo-enabled Go binary, so on
# macOS it validates TLS with the platform verifier (Security.framework). That
# verifier ignores SSL_CERT_FILE / CURL_CA_BUNDLE / NODE_EXTRA_CA_CERTS — the
# proxy trust bundle every other client on this host uses — and the secret
# egress proxy's root CA is not installed in any macOS keychain. Behind the
# ambient HTTP_PROXY/HTTPS_PROXY, every `gog` call therefore failed at the
# OAuth token refresh with:
#
#   tls: failed to verify certificate: x509: "oauth2.googleapis.com"
#   certificate is not trusted
#
# The fix routes `gog` through a wrapper that strips the ambient proxy, since
# `gog` authenticates with local OAuth tokens and never needs secret-egress
# sentinel injection.
#
# This harness stages a stub `gog` on PATH that records its argv and the
# environment it received, then asserts:
#
#   1. The wrapper `gog-cli.sh` unsets HTTP_PROXY / HTTPS_PROXY / http_proxy /
#      https_proxy / ALL_PROXY / all_proxy in the child environment.
#   2. The wrapper forwards argv unchanged and preserves unrelated env.
#   3. The sourceable shim defines a `gog` function that produces the same
#      proxy-free child environment (bash).
#   4. The production zsh sourcing path (as used by ~/.zshenv) behaves
#      identically (zsh).
#   5. The shim falls back to a proxy-free inline invocation when the shared
#      wrapper cannot be found.
#   6. The shim does not leak output into a sourcing shell.
#
# Runs under bash and includes a production-parity zsh subprocess. `python3`
# is not required.

set -euo pipefail

REPO_ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")/../.." rev-parse --show-toplevel)"
WRAPPER="${REPO_ROOT}/agents/lib/gog-cli.sh"
SHIM="${REPO_ROOT}/agents/lib/gog-with-direct-egress.sh"

failures=0

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

pass() {
  echo "  ok: $*"
}

for required in "${WRAPPER}" "${SHIM}"; do
  if [[ ! -f "${required}" ]]; then
    echo "FAIL: missing required file: ${required}" >&2
    exit 1
  fi
done

TMPDIR_TEST="$(mktemp -d -t gog-proxy-test.XXXXXX)"
trap 'rm -rf "${TMPDIR_TEST}"' EXIT

STUB_DIR="${TMPDIR_TEST}/bin"
LOG_FILE="${TMPDIR_TEST}/gog.log"
mkdir -p "${STUB_DIR}"

# Build the stub `gog`. It records its argv (one per line) and a snapshot of
# the environment variables under test to LOG_FILE, then exits 0.
cat >"${STUB_DIR}/gog" <<'STUB'
#!/usr/bin/env bash
{
  echo "--- invocation ---"
  for arg in "$@"; do
    echo "arg:${arg}"
  done
  echo "HTTP_PROXY=${HTTP_PROXY-<unset>}"
  echo "HTTPS_PROXY=${HTTPS_PROXY-<unset>}"
  echo "http_proxy=${http_proxy-<unset>}"
  echo "https_proxy=${https_proxy-<unset>}"
  echo "ALL_PROXY=${ALL_PROXY-<unset>}"
  echo "all_proxy=${all_proxy-<unset>}"
  echo "NO_PROXY=${NO_PROXY-<unset>}"
  echo "GOG_PRESERVE_ME=${GOG_PRESERVE_ME-<unset>}"
  echo "PATH=${PATH}"
} >>"${GOG_STUB_LOG}"
exit 0
STUB
chmod +x "${STUB_DIR}/gog"

# Assert that no proxy variable leaked into the recorded environment.
# The stub prints the literal sentinel `<unset>` when a variable is absent, so
# both an empty value and that sentinel count as "not leaked".
assert_proxy_free() {
  local log_file="$1" context="$2" var value
  for var in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy; do
    value="$(sed -n "s/^${var}=//p" "${log_file}" | tail -1)"
    if [[ -z "${value}" || "${value}" == "<unset>" ]]; then
      pass "${context}: ${var} unset in child environment"
    else
      fail "${context}: ${var} leaked into child environment (value='${value}')"
    fi
  done
}

# Assert the stub `gog` actually ran. Without this, an empty log would make
# every `assert_proxy_free` check pass vacuously — the wrapper could never be
# invoked at all and the suite would still be green.
assert_stub_invoked() {
  local log_file="$1" context="$2"
  if grep -q '^--- invocation ---$' "${log_file}"; then
    pass "${context}: stub gog was invoked"
  else
    fail "${context}: stub gog was never invoked (empty log)"
  fi
}

# ---------------------------------------------------------------------------
# 1 + 2. The wrapper strips the proxy and forwards argv / unrelated env.
# ---------------------------------------------------------------------------
echo "== wrapper: gog-cli.sh =="
: >"${LOG_FILE}"
PATH="${STUB_DIR}:${PATH}" \
GOG_STUB_LOG="${LOG_FILE}" \
GOG_PRESERVE_ME="keep-me" \
HTTP_PROXY="http://proxy.invalid:3128" \
HTTPS_PROXY="http://proxy.invalid:3128" \
http_proxy="http://proxy.invalid:3128" \
https_proxy="http://proxy.invalid:3128" \
ALL_PROXY="http://proxy.invalid:3128" \
all_proxy="http://proxy.invalid:3128" \
  bash "${WRAPPER}" calendar list --account someone@example.com --all \
  >/dev/null

assert_proxy_free "${LOG_FILE}" "wrapper"

assert_stub_invoked "${LOG_FILE}" "wrapper"

if grep -q '^arg:calendar$' "${LOG_FILE}" &&
   grep -q '^arg:--account$' "${LOG_FILE}" &&
   grep -q '^arg:someone@example.com$' "${LOG_FILE}" &&
   grep -q '^arg:--all$' "${LOG_FILE}"; then
  pass "wrapper: argv forwarded unchanged"
else
  fail "wrapper: argv not forwarded unchanged"
fi

if grep -q '^GOG_PRESERVE_ME=keep-me$' "${LOG_FILE}"; then
  pass "wrapper: unrelated env preserved"
else
  fail "wrapper: unrelated env was dropped"
fi

# ---------------------------------------------------------------------------
# 3. A calendar listing is paged by default: `gog` truncates at `--max 10`
#    PER CALENDAR, oldest-first, with no error and exit 0 - so a multi-day
#    window silently loses the later days. The wrapper must ask for every page.
# ---------------------------------------------------------------------------
echo "== wrapper: calendar listing pagination =="

assert_argv_contains() {
  local log_file="$1" context="$2" needle="$3"
  if grep -qxF "arg:${needle}" "${log_file}"; then
    pass "${context}: argv contains ${needle}"
  else
    fail "${context}: argv does NOT contain ${needle}"
  fi
}

assert_argv_lacks() {
  local log_file="$1" context="$2" needle="$3"
  if grep -qxF "arg:${needle}" "${log_file}"; then
    fail "${context}: argv unexpectedly contains ${needle}"
  else
    pass "${context}: argv does not contain ${needle}"
  fi
}

: >"${LOG_FILE}"
PATH="${STUB_DIR}:${PATH}" \
GOG_STUB_LOG="${LOG_FILE}" \
  bash "${WRAPPER}" calendar list --account someone@example.com --all \
  --from 2026-12-21 --to 2026-12-22 \
  >/dev/null

assert_argv_contains "${LOG_FILE}" "calendar list" "--all-pages"
assert_argv_contains "${LOG_FILE}" "calendar list" "--max"
assert_argv_contains "${LOG_FILE}" "calendar list" "250"

# An explicit --max from the caller is respected, not overridden.
: >"${LOG_FILE}"
PATH="${STUB_DIR}:${PATH}" \
GOG_STUB_LOG="${LOG_FILE}" \
  bash "${WRAPPER}" calendar list --account someone@example.com --max 5 \
  >/dev/null

assert_argv_contains "${LOG_FILE}" "calendar list (explicit --max)" "5"
assert_argv_lacks "${LOG_FILE}" "calendar list (explicit --max)" "--all-pages"

# A NON-calendar command must never receive --all-pages: `drive` and
# `contacts` reject it outright ("unknown flag --all-pages").
: >"${LOG_FILE}"
PATH="${STUB_DIR}:${PATH}" \
GOG_STUB_LOG="${LOG_FILE}" \
  bash "${WRAPPER}" drive search "calendar" \
  >/dev/null

assert_argv_lacks "${LOG_FILE}" "drive search" "--all-pages"
assert_argv_lacks "${LOG_FILE}" "drive search" "--max"

# ---------------------------------------------------------------------------
# 3. The sourceable shim defines gog() and produces a proxy-free child.
# ---------------------------------------------------------------------------
echo "== shim: bash =="
: >"${LOG_FILE}"
PATH="${STUB_DIR}:${PATH}" \
GOG_STUB_LOG="${LOG_FILE}" \
HTTP_PROXY="http://proxy.invalid:3128" \
HTTPS_PROXY="http://proxy.invalid:3128" \
http_proxy="http://proxy.invalid:3128" \
https_proxy="http://proxy.invalid:3128" \
ALL_PROXY="http://proxy.invalid:3128" \
all_proxy="http://proxy.invalid:3128" \
  bash -c "source '${SHIM}'; gog calendar list --from 2026-01-01" >/dev/null

assert_proxy_free "${LOG_FILE}" "shim/bash"
assert_stub_invoked "${LOG_FILE}" "shim/bash"

if grep -q '^arg:--from$' "${LOG_FILE}" && grep -q '^arg:2026-01-01$' "${LOG_FILE}"; then
  pass "shim/bash: argv forwarded unchanged"
else
  fail "shim/bash: argv not forwarded unchanged"
fi

# ---------------------------------------------------------------------------
# 4. Production-parity zsh sourcing path (~/.zshenv sources the shim).
# ---------------------------------------------------------------------------
echo "== shim: zsh (production parity) =="
if command -v zsh >/dev/null 2>&1; then
  : >"${LOG_FILE}"
  PATH="${STUB_DIR}:${PATH}" \
  GOG_STUB_LOG="${LOG_FILE}" \
  HTTP_PROXY="http://proxy.invalid:3128" \
  HTTPS_PROXY="http://proxy.invalid:3128" \
  http_proxy="http://proxy.invalid:3128" \
  https_proxy="http://proxy.invalid:3128" \
  ALL_PROXY="http://proxy.invalid:3128" \
  all_proxy="http://proxy.invalid:3128" \
    zsh -c "source '${SHIM}'; gog gmail search 'newer_than:1d'" >/dev/null

  assert_proxy_free "${LOG_FILE}" "shim/zsh"
  assert_stub_invoked "${LOG_FILE}" "shim/zsh"

  if grep -q '^arg:gmail$' "${LOG_FILE}" && grep -q '^arg:search$' "${LOG_FILE}"; then
    pass "shim/zsh: argv forwarded unchanged"
  else
    fail "shim/zsh: argv not forwarded unchanged"
  fi
else
  echo "  skip: zsh not available"
fi

# ---------------------------------------------------------------------------
# 5. Fallback when the shared wrapper cannot be found.
#
# The shim recomputes `__gog_shim_dir` at source time from BASH_SOURCE, so
# clearing the variable *before* sourcing does not isolate the shim: the
# sibling-dir candidate still resolves to the real wrapper. To genuinely
# exercise the fallback we source a COPY of the shim from an isolated
# directory that has no sibling `gog-cli.sh`, with HOME pointed at the temp
# dir so the `${HOME}/.openclaw/...` candidate cannot resolve either.
# We then assert that resolution actually failed before invoking `gog`, so
# the test fails if resolution unexpectedly succeeds.
# ---------------------------------------------------------------------------
echo "== shim: missing-wrapper fallback =="
ISOLATED_DIR="${TMPDIR_TEST}/isolated"
mkdir -p "${ISOLATED_DIR}"
cp "${SHIM}" "${ISOLATED_DIR}/gog-with-direct-egress.sh"

# Guard the fixture: the isolated directory must not contain a wrapper.
if [[ -e "${ISOLATED_DIR}/gog-cli.sh" ]]; then
  fail "shim/fallback: isolated fixture unexpectedly contains gog-cli.sh"
else
  pass "shim/fallback: isolated fixture has no sibling gog-cli.sh"
fi

: >"${LOG_FILE}"
fallback_out=""
fallback_rc=0
fallback_out="$(PATH="${STUB_DIR}:${PATH}" \
GOG_STUB_LOG="${LOG_FILE}" \
HTTP_PROXY="http://proxy.invalid:3128" \
HTTPS_PROXY="http://proxy.invalid:3128" \
http_proxy="http://proxy.invalid:3128" \
https_proxy="http://proxy.invalid:3128" \
ALL_PROXY="http://proxy.invalid:3128" \
all_proxy="http://proxy.invalid:3128" \
  bash -c "HOME='${TMPDIR_TEST}'; source '${ISOLATED_DIR}/gog-with-direct-egress.sh'; \
    if __gog_shim_resolve_wrapper >/dev/null 2>&1; then echo 'RESOLVED'; else echo 'UNRESOLVED'; fi; \
    gog drive search 'x'" 2>&1)" || fallback_rc=$?

if [[ "${fallback_out}" == *"UNRESOLVED"* ]]; then
  pass "shim/fallback: wrapper resolution failed as intended (fallback branch taken)"
else
  fail "shim/fallback: expected UNRESOLVED, got: ${fallback_out}"
fi

if [[ "${fallback_out}" == *"RESOLVED"* && "${fallback_out}" != *"UNRESOLVED"* ]]; then
  fail "shim/fallback: wrapper resolved unexpectedly — fallback branch was NOT exercised"
else
  pass "shim/fallback: fallback branch was actually exercised"
fi

if [[ "${fallback_rc}" -eq 0 ]]; then
  pass "shim/fallback: fallback invocation succeeded"
else
  fail "shim/fallback: fallback invocation failed (exit ${fallback_rc})"
fi

assert_proxy_free "${LOG_FILE}" "shim/fallback"
assert_stub_invoked "${LOG_FILE}" "shim/fallback"

if grep -q '^arg:drive$' "${LOG_FILE}" && grep -q '^arg:search$' "${LOG_FILE}"; then
  pass "shim/fallback: argv forwarded unchanged"
else
  fail "shim/fallback: argv not forwarded unchanged"
fi

# ---------------------------------------------------------------------------
# 6. Sourcing the shim must not print anything to the sourcing shell.
# ---------------------------------------------------------------------------
echo "== shim: silent on source =="
source_output="$(bash -c "source '${SHIM}'" 2>&1)"
if [[ -z "${source_output}" ]]; then
  pass "shim: sourcing is silent"
else
  fail "shim: sourcing produced output: ${source_output}"
fi

echo
if [[ "${failures}" -eq 0 ]]; then
  echo "PASS: all gog proxy-bypass assertions held"
  exit 0
fi
echo "FAILURES: ${failures}" >&2
exit 1
