#!/usr/bin/env bash
# Regression guard for agents/lib/gh-with-agent-token.sh (task b0d1b42e,
# AC1 + AC2). Stage a stub `gh` binary on PATH that records argv and the
# environment the shim passed, then assert that:
#
#   1. The shim scopes Quinn to her dedicated profile and refuses Lox's
#      unsupported ambient credential.
#   2. The shim unsets `GITHUB_TOKEN` / `GH_TOKEN` for an allowed agent.
#   3. The shim exports `GH_CONFIG_DIR=~/.config/gh-<agent>` and
#      `GH_TOKEN=$<AGENT>_GITHUB_TOKEN` for an allowed agent.
#   4. When the per-agent token env var is unset, the shim still unsets the
#      bare ambient vars and scopes `GH_CONFIG_DIR` so the agent's keyring
#      profile is used instead of the host default (AC2 graceful degradation).
#   5. `GH_SHIM_AGENT` explicit override beats runtime-derived identity.
#   6. The production zsh sourcing path stays silent and routes by CODEX_HOME.
#
# The harness runs under bash and includes a production-parity zsh subprocess;
# `python3` is not required. Stub `gh` records argv + env to a temp log so the
# assertions can read what the shim actually forwarded.

set -euo pipefail

REPO_ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")/../.." rev-parse --show-toplevel)"
SHIM="${REPO_ROOT}/agents/lib/gh-with-agent-token.sh"

if [[ ! -f "${SHIM}" ]]; then
  echo "FAIL: shim not found at ${SHIM}" >&2
  exit 1
fi

TMPDIR_TEST="$(mktemp -d -t gh-shim-test.XXXXXX)"
trap 'rm -rf "${TMPDIR_TEST}"' EXIT

STUB_DIR="${TMPDIR_TEST}/bin"
LOG_FILE="${TMPDIR_TEST}/gh.log"
mkdir -p "${STUB_DIR}"

# Build the stub `gh`. It records its argv (one per line) and a snapshot of
# the relevant environment variables to LOG_FILE, then exits 0.
cat >"${STUB_DIR}/gh" <<'STUB'
#!/usr/bin/env bash
emit_argv() {
  local first=1 a
  printf 'argv:'
  for a in "$@"; do
    if [[ ${first} -eq 1 ]]; then
      printf ' %s' "${a}"
      first=0
    else
      printf '|%s' "${a}"
    fi
  done
  printf '\n'
}
emit_argv "$@"
printf 'GITHUB_TOKEN=%s\n' "${GITHUB_TOKEN-<unset>}"
printf 'GH_TOKEN=%s\n' "${GH_TOKEN-<unset>}"
printf 'GH_CONFIG_DIR=%s\n' "${GH_CONFIG_DIR-<unset>}"
# `gh api user --jq .login` prints exactly one line: the login. The stub prints
# it last so the wrapper's last-line comparison works.
if [[ "${1:-}" == "api" && "${2:-}" == "user" ]]; then
  printf '%s\n' "${GH_STUB_LOGIN:-rowanstoffer}"
fi
exit 0
STUB
chmod +x "${STUB_DIR}/gh"

# Helpers --------------------------------------------------------------------

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

pass() {
  echo "ok $1"
}

# Runs the shim under a controlled env. Sources the shim (so the `gh` shell
# function is defined) then invokes `gh <args>`, capturing the stub's log.
run_shim() {
  : >"${LOG_FILE}"
  unset -f gh gh-with-agent-token 2>/dev/null || true

  (
    # Minimal PATH so the stub is the only `gh` on PATH. The shim still calls
    # `command gh`, which resolves via PATH.
    export PATH="${STUB_DIR}:/usr/bin:/bin"
    export HOME="${TMPDIR_TEST}/agent-home"
    mkdir -p "${HOME}"
    # Apply caller-supplied env (PATH, agent identity, token vars, ambient
    # overrides).
    for kv in "$@"; do
      export "${kv?}"
    done
    # Source the shim with a clean function table so prior cases do not leak.
    source "${SHIM}"
    # Invoke the wrapper.
    gh api user --jq .login || true
  ) >"${LOG_FILE}" 2>&1
}

# Runs a write command through the shim and records the exit code. The write
# identity gate must refuse (non-zero) before the write reaches the stub.
run_shim_write() {
  : >"${LOG_FILE}"
  unset -f gh gh-with-agent-token 2>/dev/null || true

  (
    export PATH="${STUB_DIR}:/usr/bin:/bin"
    export HOME="${TMPDIR_TEST}/agent-home"
    mkdir -p "${HOME}"
    for kv in "$@"; do
      export "${kv?}"
    done
    source "${SHIM}"
    local_code=0
    gh pr merge 123 --auto || local_code=$?
    printf 'EXIT=%s\n' "${local_code}"
  ) >"${LOG_FILE}" 2>&1
}

# Runs an arbitrary gh invocation through the shim and records the exit code.
# Usage: run_shim_cmd <env-assignment>... -- <gh args...>
# An env assignment of the form `VAR=` exports an empty value, which the
# agent resolver treats as unset (that is how the "unresolved agent" case is
# expressed).
run_shim_cmd() {
  : >"${LOG_FILE}"
  unset -f gh gh-with-agent-token 2>/dev/null || true

  (
    export PATH="${STUB_DIR}:/usr/bin:/bin"
    export HOME="${TMPDIR_TEST}/agent-home"
    mkdir -p "${HOME}"
    cmd_args=()
    seen_sep=0
    for kv in "$@"; do
      if [[ "${seen_sep}" -eq 1 ]]; then
        cmd_args+=("${kv}")
        continue
      fi
      if [[ "${kv}" == "--" ]]; then
        seen_sep=1
        continue
      fi
      export "${kv?}"
    done
    source "${SHIM}"
    local_code=0
    gh "${cmd_args[@]}" || local_code=$?
    printf 'EXIT=%s\n' "${local_code}"
  ) >"${LOG_FILE}" 2>&1
}

# Creates a per-agent gh profile directory inside the test HOME.
make_profile() {
  mkdir -p "${TMPDIR_TEST}/agent-home/.config/gh-${1}"
}

assert_log_contains() {
  local needle="$1"
  if ! grep -qF -- "${needle}" "${LOG_FILE}"; then
    echo "=== captured log ===" >&2
    cat "${LOG_FILE}" >&2 || true
    echo "=== end log ===" >&2
    echo "expected log to contain: ${needle}" >&2
    fail "assertion failed"
  fi
}

assert_log_not_contains() {
  local needle="$1"
  if grep -qF -- "${needle}" "${LOG_FILE}"; then
    echo "=== captured log ===" >&2
    cat "${LOG_FILE}" >&2 || true
    echo "=== end log ===" >&2
    echo "expected log NOT to contain: ${needle}" >&2
    fail "assertion failed"
  fi
}

# Case 1: Quinn uses her dedicated profile; ambient credentials are removed.
run_shim \
  "GH_SHIM_AGENT=quinn" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "QUINN_GITHUB_TOKEN=ghp_quinn_scoped"
assert_log_not_contains 'GITHUB_TOKEN=ghp_quinn_ambient'
assert_log_contains 'GITHUB_TOKEN=<unset>'
assert_log_contains 'GH_TOKEN=ghp_quinn_scoped'
assert_log_contains "GH_CONFIG_DIR=${TMPDIR_TEST}/agent-home/.config/gh-quinn"
pass "quinn: dedicated profile scoped and ambient token removed"

# Case 2: Lox has no GitHub profile; ambient credentials are refused.
run_shim \
  "GH_SHIM_AGENT=lox" \
  "GITHUB_TOKEN=ghp_lox_ambient"
assert_log_contains 'refusing ambient GITHUB_TOKEN/GH_TOKEN because agent identity is not scoped'
assert_log_not_contains 'argv: api user'
pass "lox: unsupported ambient credential refused"

# Case 3: Rowan with per-agent token — shim unsets ambient and sets
# GH_CONFIG_DIR + GH_TOKEN to the rowan-scoped values (AC1 + AC2).
run_shim \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "GH_TOKEN=ghp_quinn_ambient_via_legacy" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped"
assert_log_not_contains 'GITHUB_TOKEN=ghp_quinn_ambient'
assert_log_not_contains 'GH_TOKEN=ghp_quinn_ambient_via_legacy'
assert_log_contains 'GITHUB_TOKEN=<unset>'
assert_log_contains 'GH_TOKEN=ghp_rowan_scoped'
assert_log_contains "GH_CONFIG_DIR=${TMPDIR_TEST}/agent-home/.config/gh-rowan"
pass "rowan: ambient vars unset, GH_TOKEN set to ROWAN_GITHUB_TOKEN, GH_CONFIG_DIR scoped"

# Case 4: Ash with per-agent token — same shape as Rowan, different identity.
run_shim \
  "GH_SHIM_AGENT=ash" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ASH_GITHUB_TOKEN=ghp_ash_scoped"
assert_log_not_contains 'GITHUB_TOKEN=ghp_quinn_ambient'
assert_log_contains 'GITHUB_TOKEN=<unset>'
assert_log_contains 'GH_TOKEN=ghp_ash_scoped'
assert_log_contains "GH_CONFIG_DIR=${TMPDIR_TEST}/agent-home/.config/gh-ash"
pass "ash: scoped identity applied (AC1 cross-agent)"

# Case 5: Ivy with per-agent token.
run_shim \
  "GH_SHIM_AGENT=ivy" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "IVY_GITHUB_TOKEN=ghp_ivy_scoped"
assert_log_not_contains 'GITHUB_TOKEN=ghp_quinn_ambient'
assert_log_contains 'GH_TOKEN=ghp_ivy_scoped'
assert_log_contains "GH_CONFIG_DIR=${TMPDIR_TEST}/agent-home/.config/gh-ivy"
pass "ivy: scoped identity applied (AC1 cross-agent)"

# Case 6: Rowan but ROWAN_GITHUB_TOKEN is unset. Shim must still unset the
# ambient vars and select Rowan's config/keyring profile, never the host's
# default Quinn profile (AC2 graceful degradation).
run_shim \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "GH_TOKEN=ghp_legacy_quinn"
# Both ambient vars must be unset even though no per-agent token was found.
assert_log_contains 'GITHUB_TOKEN=<unset>'
assert_log_contains 'GH_TOKEN=<unset>'
assert_log_contains "GH_CONFIG_DIR=${TMPDIR_TEST}/agent-home/.config/gh-rowan"
pass "rowan without token: ambient vars unset, Rowan GH_CONFIG_DIR retained"

# Case 7: GH_SHIM_AGENT overrides AGENT_ID (explicit override beats env).
run_shim \
  "GH_SHIM_AGENT=ash" \
  "AGENT_ID=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ASH_GITHUB_TOKEN=ghp_ash_scoped"
assert_log_contains 'GH_TOKEN=ghp_ash_scoped'
assert_log_contains "GH_CONFIG_DIR=${TMPDIR_TEST}/agent-home/.config/gh-ash"
assert_log_not_contains 'GH_TOKEN=ghp_rowan'
pass "GH_SHIM_AGENT override beats AGENT_ID"

# Case 8: Agent identity unresolved but ambient GITHUB_TOKEN is set — shim
# refuses to pass it through (AC3 observability).
unset -f gh gh-with-agent-token 2>/dev/null || true
STDOUT_FILE="${TMPDIR_TEST}/stdout"
STDERR_FILE="${TMPDIR_TEST}/stderr"
: >"${STDOUT_FILE}"
: >"${STDERR_FILE}"
(
  export PATH="${STUB_DIR}:/usr/bin:/bin"
  export HOME="${TMPDIR_TEST}/agent-home"
  export GITHUB_TOKEN=ghp_quinn_ambient
  unset GH_SHIM_AGENT OPENCLAW_AGENT_ID CODEX_HOME AGENT_ID
  source "${SHIM}"
  gh api user --jq .login
) >"${STDOUT_FILE}" 2>"${STDERR_FILE}" || true
# The stub must not run and the refusal must be explicit.
if grep -qF 'GITHUB_TOKEN=ghp_quinn_ambient' "${STDOUT_FILE}"; then
  cat "${STDOUT_FILE}" >&2 || true
  fail "unresolved identity: ambient GITHUB_TOKEN was passed through"
fi
# The refusal line must appear on stderr.
if ! grep -qF 'gh-with-agent-token: refusing ambient GITHUB_TOKEN/GH_TOKEN because agent identity is not scoped' "${STDERR_FILE}"; then
  echo "=== stderr ===" >&2
  cat "${STDERR_FILE}" >&2 || true
  fail "unresolved identity: expected one-line stderr refusal"
fi
pass "unresolved identity: ambient credential refused (AC3 observability)"

# Case 9: argv passes through verbatim after the shim wraps. The stub records
# argv as `argv: api|user|--jq|.login` (first arg separated by space, the
# rest by `|`) — make sure that exact ordering is preserved end-to-end.
run_shim \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped"
assert_log_contains 'argv: api|user|--jq|.login'
pass "argv passes through unchanged"

# Case 10: production shells are zsh. Sourcing under `set -u` must stay silent,
# must not emit function bodies, and CODEX_HOME must beat a stale AGENT_ID left
# by a previous broken ~/.zshenv installation.
if command -v zsh >/dev/null 2>&1; then
  ZSH_LOG="${TMPDIR_TEST}/zsh.log"
  env -i \
    HOME="${TMPDIR_TEST}/agent-home" \
    PATH="${STUB_DIR}:/usr/bin:/bin" \
    SHIM="${SHIM}" \
    CODEX_HOME="${TMPDIR_TEST}/.openclaw/agents/rowan/agent/codex-home" \
    AGENT_ID=ivy \
    GITHUB_TOKEN=ghp_quinn_ambient \
    ROWAN_GITHUB_TOKEN=ghp_rowan_scoped \
    zsh -f -c 'set -u; source "$SHIM"; gh api user --jq .login' >"${ZSH_LOG}" 2>&1
  if grep -qE 'bad substitution|BASH_SOURCE|^gh \(\)' "${ZSH_LOG}"; then
    cat "${ZSH_LOG}" >&2
    fail "zsh sourcing emitted an error or function dump"
  fi
  if ! grep -qF 'GH_TOKEN=ghp_rowan_scoped' "${ZSH_LOG}" || \
     ! grep -qF "GH_CONFIG_DIR=${TMPDIR_TEST}/agent-home/.config/gh-rowan" "${ZSH_LOG}"; then
    cat "${ZSH_LOG}" >&2
    fail "zsh did not resolve Rowan from CODEX_HOME"
  fi
  pass "zsh: silent sourcing and CODEX_HOME-scoped Rowan identity"
fi

# Case 11: a write with a MISSING per-agent profile fails closed. It must not
# fall back to the default profile (~/.config/gh, account quinnstoffer) and the
# write must never reach the stub (task b1d98dc5, AC1 + AC3).
rm -rf "${TMPDIR_TEST}/agent-home/.config/gh-rowan"
run_shim_write \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped"
assert_log_contains 'refusing write: per-agent gh profile'
assert_log_contains 'is missing for agent rowan'
assert_log_contains 'EXIT=1'
assert_log_not_contains 'argv: pr|merge|123|--auto'
pass "rowan write with missing profile: fails closed, no write, no default-profile fallback"

# Case 12: a write where the acting account differs from the expected account
# for that agent is REFUSED even though the role precondition is satisfied
# (task b1d98dc5, AC3 — the #1354 case).
make_profile rowan
run_shim_write \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped" \
  "GH_STUB_LOGIN=quinnstoffer"
assert_log_contains 'refusing write: acting account quinnstoffer does not match the expected account rowanstoffer'
assert_log_contains 'EXIT=1'
assert_log_not_contains 'argv: pr|merge|123|--auto'
pass "rowan write acting as quinnstoffer: refused before the write"

# Case 13: a write where the acting account matches the agent's expected
# account is allowed through.
make_profile rowan
run_shim_write \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped" \
  "GH_STUB_LOGIN=rowanstoffer"
assert_log_contains 'argv: pr|merge|123|--auto'
assert_log_contains 'EXIT=0'
pass "rowan write acting as rowanstoffer: allowed through"

# Case 14: a READ is not identity-gated — it must still work with no profile
# present, so read paths are not broken by the write gate.
rm -rf "${TMPDIR_TEST}/agent-home/.config/gh-rowan"
run_shim \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped"
assert_log_contains 'argv: api|user|--jq|.login'
pass "rowan read without a profile: reads are not identity-gated"

# Case 15: `gh api <path> --input <file>` POSTs with no method flag, so it
# must be classified as a WRITE and identity-gated. A mismatched acting
# account is refused before the request reaches GitHub (task b1d98dc5).
make_profile rowan
run_shim_cmd \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped" \
  "GH_STUB_LOGIN=quinnstoffer" \
  -- api /repos/x/y --input body.json
assert_log_contains 'refusing write: acting account quinnstoffer does not match the expected account rowanstoffer'
assert_log_contains 'EXIT=1'
assert_log_not_contains 'argv: api|/repos/x/y|--input|body.json'
pass "gh api --input is gated as a write and refused on identity mismatch"

# Case 15b: the same call with the agent's OWN account is allowed through.
make_profile rowan
run_shim_cmd \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped" \
  "GH_STUB_LOGIN=rowanstoffer" \
  -- api /repos/x/y --input body.json
assert_log_contains 'argv: api|/repos/x/y|--input|body.json'
assert_log_contains 'EXIT=0'
pass "gh api --input allowed when the acting account is the agent's own"

# Case 16: an explicitly-GET `gh api` call is still a READ and is not gated.
rm -rf "${TMPDIR_TEST}/agent-home/.config/gh-rowan"
run_shim_cmd \
  "GH_SHIM_AGENT=rowan" \
  "GITHUB_TOKEN=ghp_quinn_ambient" \
  "ROWAN_GITHUB_TOKEN=ghp_rowan_scoped" \
  "GH_STUB_LOGIN=quinnstoffer" \
  -- api --method GET /repos/x/y
assert_log_contains 'argv: api|--method|GET|/repos/x/y'
assert_log_contains 'EXIT=0'
pass "gh api --method GET stays a read and is not identity-gated"

# Case 17: when the agent identity cannot be resolved at all, a write is
# REFUSED instead of running under the default profile's account (the #1354
# failure mode). There is no expected login and no profile, so the write
# cannot be proved — it must not run.
run_shim_cmd \
  "GH_SHIM_AGENT=" \
  "OPENCLAW_AGENT_ID=" \
  "CODEX_HOME=" \
  "AGENT_ID=" \
  -- pr create --title x --body y
assert_log_contains 'refusing write: agent identity could not be resolved'
assert_log_contains 'EXIT=1'
assert_log_not_contains 'argv: pr|create|--title|x|--body|y'
pass "unresolved agent: write refused, no default-profile fallback"

# Case 18: an unresolved agent does NOT break reads — a read still runs
# (the ambient credential is cleared because an ambient token with no agent
# identity is refused by design, see case 8).
run_shim_cmd \
  "GH_SHIM_AGENT=" \
  "OPENCLAW_AGENT_ID=" \
  "CODEX_HOME=" \
  "AGENT_ID=" \
  "GITHUB_TOKEN=" \
  "GH_TOKEN=" \
  -- api user --jq .login
assert_log_contains 'argv: api|user|--jq|.login'
assert_log_contains 'EXIT=0'
pass "unresolved agent: reads still run"

echo
echo "All gh-with-agent-token.sh tests passed."
