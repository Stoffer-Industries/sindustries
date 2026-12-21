#!/usr/bin/env bash
# deploy.test.sh — AC1 regression guard for infra/cloud/bin/deploy.
#
# Stages a stub `flyctl` in PATH that records argv to $FLY_LOG, plus a
# stub `curl` and a stub `python3` (for the version/machines shaping).
# Runs bin/deploy against the staging Fly apps and asserts:
#
#   1. Missing service argument fails fast (exit 1, no flyctl invocations).
#   2. Unknown service argument fails fast (exit 1, no flyctl invocations).
#   3. --image flag is forwarded to `flyctl deploy --image ...` for the
#      matched service; :latest is refused (a usage error, reported before
#      any environment preflight).
#   4. Without --image, no `--image` is appended (uses local source).
#   5. Missing FLY_API_TOKEN fails preflight (exit 2, no flyctl deploy).
#   6. The post-deploy smoke check GETs EVERY `/health` route of the
#      consolidated platform — all three, plus the worker startup log —
#      for EVERY service alias. The aliases are shared-fate: they all
#      deploy one app, so a narrow smoke set would report a broken
#      sibling child as a successful deploy.
#   7. --dry-run prints the deploy command and exits 0 without invoking
#      `flyctl deploy`.
#   8. Source deploys refuse a dirty worktree so GIT_COMMIT_SHA cannot
#      misrepresent the image contents.
#   9. Every service name resolves to the consolidated platform app (the
#      per-service staging apps were destroyed at the cutover), and the
#      deploy is opt-in for ALL of them, not just "platform".

set -euo pipefail

# tests/ -> bin/ -> cloud/ -> infra/ -> repo root (4 levels up)
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
if command -v git >/dev/null 2>&1 && [[ -d "$REPO_ROOT/.git" ]]; then
  REPO_ROOT="$(git -C "$REPO_ROOT" rev-parse --show-toplevel)"
fi

SCRIPT="$REPO_ROOT/infra/cloud/bin/deploy"
[[ -f "$SCRIPT" ]] || { echo "FAIL: $SCRIPT not found"; exit 1; }

# bash 4+ is required for the associative arrays in bin/deploy. Operators
# on macOS need Homebrew bash first in PATH (Quinn does; CI Ubuntu does).
if ! bash -c 'declare -A FLY_APP_FOR=([x]=y) && echo "${!FLY_APP_FOR[*]}"' >/dev/null 2>&1; then
  echo "FAIL: bash 4+ required (associative arrays). Run with PATH=/opt/homebrew/bin:\$PATH" >&2
  exit 1
fi

TMP="$(mktemp -d)"
DIRTY_SENTINEL="$REPO_ROOT/.deploy-dirty-guard-test"
cleanup() {
  rm -rf "$TMP"
  rm -f "$DIRTY_SENTINEL"
}
trap cleanup EXIT

# ---------- stub flyctl -----------------------------------------------------

mkdir -p "$TMP/bin"
cat >"$TMP/bin/flyctl" <<'STUB'
#!/usr/bin/env bash
printf 'INVOKED: %s\n' "$*" >>"$FLY_LOG"
case "$1" in
  config)
    exit 0 ;;
  apps)
    case "$2" in
      list) printf '%s' "${FLY_LIST_JSON:-[]}" ;;
    esac ;;
  deploy)
    # Real call would push a canary. Stub exits 0 so the script proceeds
    # to the version / machines / smoke steps.
    exit 0 ;;
  releases)
    # bin/deploy calls `flyctl releases --app <app> --json` after deploy
    # to surface the version. Real flyctl returns an array; mirror that.
    printf '[{"Version":42,"CreatedAt":"2026-09-15T08:00:00Z","Description":"stub"}]'
    ;;
  machines)
    printf '[{"id":"m_stub_1","region":"syd","state":"started","name":"tasks-api"}]'
    ;;
  logs)
    # EVERY alias smoke-checks the worker startup line, because every
    # alias deploys the one shared app. The stub therefore emits the line
    # by default (a healthy consolidated platform has the worker child
    # running); FLY_WORKER_STARTUP=0 suppresses it for the failure path.
    if [[ "${FLY_WORKER_STARTUP:-1}" != "0" ]]; then
      printf '[content-scheduler-worker] starting (adapter=bullmq)\n'
    fi
    exit 0 ;;
  *)
    exit 0 ;;
esac
STUB
chmod +x "$TMP/bin/flyctl"

# ---------- stub curl (success by default) -------------------------------

cat >"$TMP/bin/curl" <<'STUB'
#!/usr/bin/env bash
printf 'INVOKED: curl %s\n' "$*" >>"$FLY_LOG"
if [[ -n "${FLY_CURL_COUNT_FILE:-}" ]]; then
  count=0
  [[ -f "$FLY_CURL_COUNT_FILE" ]] && count="$(cat "$FLY_CURL_COUNT_FILE")"
  count=$((count + 1))
  printf '%s' "$count" >"$FLY_CURL_COUNT_FILE"
  if (( count <= ${FLY_CURL_FAIL_COUNT:-0} )); then
    exit 1
  fi
fi
exit "${FLY_CURL_EXIT:-0}"
STUB
chmod +x "$TMP/bin/curl"

# ---------- stub git (a build context that is not a git tree) -------------

# A `git` that fails every probe, so bin/deploy resolves no version
# signal -- the non-git export directory shape from the 2026-12-15
# incident. `--show-toplevel` still answers, because bin/deploy uses it
# to locate the repo root when it runs from a checkout.
mkdir -p "$TMP/nogit"
cat >"$TMP/nogit/git" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *--show-toplevel*)
    printf '%s\n' "${SIMULATED_REPO_ROOT:-$PWD}"
    exit 0 ;;
esac
echo "fatal: not a git repository (simulated non-git build context)" >&2
exit 128
STUB
chmod +x "$TMP/nogit/git"

# ---------- helpers --------------------------------------------------------

run_deploy() {
  local expected_exit="$1"; shift
  local out err log
  set +e
  out="$(
    PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$@" "$SCRIPT" "$@" 2>&1
  )"
  local rc=$?
  set -e
  printf '%s' "$out"
  return "$rc"
}

assert_eq() {
  if [[ "$2" != "$3" ]]; then
    echo "FAIL: $1 — expected [$2], got [$3]" >&2
    exit 1
  fi
}

assert_log_contains() {
  local pattern="$1"
  if ! grep -q -- "$pattern" "$TMP/fly.log" 2>/dev/null; then
    echo "FAIL: expected log to contain [$pattern], was:" >&2
    cat "$TMP/fly.log" >&2 || true
    exit 1
  fi
}

assert_log_absent() {
  local pattern="$1"
  if grep -q -- "$pattern" "$TMP/fly.log" 2>/dev/null; then
    echo "FAIL: expected log to NOT contain [$pattern], was:" >&2
    cat "$TMP/fly.log" >&2 || true
    exit 1
  fi
}

# The helpers above read the flyctl STUB's invocation log, so they are
# blind to anything the deploy script itself printed -- and a refusal
# message is printed by the script, on stderr, and never reaches
# flyctl. These two read the script's own output instead.
assert_output_contains() {
  local pattern="$1" output="$2"
  if ! printf '%s\n' "$output" | grep -q -- "$pattern"; then
    echo "FAIL: expected output to contain [$pattern], was:" >&2
    printf '%s\n' "$output" >&2
    exit 1
  fi
}

assert_output_absent() {
  local pattern="$1" output="$2"
  if printf '%s\n' "$output" | grep -q -- "$pattern"; then
    echo "FAIL: expected output to NOT contain [$pattern], was:" >&2
    printf '%s\n' "$output" >&2
    exit 1
  fi
}

reset_log() { : >"$TMP/fly.log"; }
export FLY_LIST_JSON='[{"Name":"sindustries-platform-staging"}]'

# ---------- tests ----------------------------------------------------------

echo "test: missing service argument"
reset_log
out="$(PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" 2>&1 || true)"
assert_eq "missing service exit code" "1" "$(PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT"; echo $?)"
assert_log_absent "INVOKED: deploy"

echo "test: unknown service argument"
reset_log
set +e
PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" not-a-service 2>&1
rc=$?
set -e
assert_eq "unknown service exit code" "1" "$rc"
assert_log_absent "INVOKED: deploy"

echo "test: --image latest is refused"
reset_log
set +e
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api --image registry/repo:latest 2>&1
rc=$?
set -e
assert_eq ":latest exit code" "1" "$rc"
assert_log_absent "INVOKED: deploy"

echo "test: --image pinned tag is forwarded"
reset_log
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api --image registry/repo:abc1234def5678 2>&1
assert_eq "deploy tasks-api exit code" "0" "$?"
assert_log_contains "INVOKED: config validate --config infra/cloud/fly/platform.staging.fly.toml"
assert_log_contains "INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml --strategy canary --wait-timeout 600 --env GIT_COMMIT_SHA=abc1234def5678 --image registry/repo:abc1234def5678"
assert_log_contains "INVOKED: releases --app sindustries-platform-staging --json"
assert_log_contains "INVOKED: machines list --app sindustries-platform-staging --json"
assert_log_contains "INVOKED: curl"

echo "test: no --image means no --image flag in deploy argv"
reset_log
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" budget-api 2>&1
assert_eq "deploy budget-api exit code" "0" "$?"
# The deploy argv for budget-api should NOT contain "--image"
if grep -E "INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml .*--image" "$TMP/fly.log"; then
  echo "FAIL: budget-api deploy should not pass --image when caller didn't pass one" >&2
  exit 1
fi
assert_log_contains "INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml --strategy canary --wait-timeout 600 --env GIT_COMMIT_SHA="

echo "test: API smoke check retries while the promoted machine finishes starting"
reset_log
: >"$TMP/curl.count"
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true FLY_CURL_COUNT_FILE="$TMP/curl.count" FLY_CURL_FAIL_COUNT=1 \
  SMOKE_RETRY_DELAY_SECONDS=0 PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" \
  "$SCRIPT" tasks-api 2>&1
assert_eq "deploy tasks-api retry exit code" "0" "$?"
# The smoke set is app-scoped (shared fate), so a tasks-api deploy probes
# all THREE health routes. The stub fails the first curl call only, so the
# total is: 1 failed attempt + 1 successful retry (the tasks-api route) +
# 1 each for the budget-api and content-scheduler routes = 4.
assert_eq "curl call count (3 routes + 1 retry)" "4" "$(cat "$TMP/curl.count")"

echo "test: content-scheduler-api maps to the consolidated platform app"
reset_log
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" \
  "$SCRIPT" content-scheduler-api --image registry/repo:cafe1234 2>&1
assert_eq "deploy content-scheduler-api exit code" "0" "$?"
assert_log_contains "INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml --strategy canary --wait-timeout 600 --env GIT_COMMIT_SHA=cafe1234 --image registry/repo:cafe1234"

echo "test: every service alias smoke-checks the FULL platform set (shared fate)"
# Every alias deploys the one shared app, so every alias must validate
# every child. A narrow set would let a dead sibling child pass.
for alias in tasks-api budget-api content-scheduler-api auto-post-worker platform; do
  reset_log
  FLY_API_TOKEN=stub FLY_WORKER_STARTUP=1 STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" \
    "$SCRIPT" "$alias" --image registry/repo:aaaabbbbccccdddd 2>&1
  assert_eq "deploy $alias exit code" "0" "$?"
  # stable-fallback: provider URL is the documented path-prefix route; the stable hostnames are live (CNAME + cert landed 2026-11-10, verified live 2026-11-20, task 5cb4a8fe)
  assert_log_contains "INVOKED: curl --fail --silent --show-error --max-time 10 https://sindustries-platform-staging.fly.dev/tasks-api/health"
  # stable-fallback: provider URL is the documented path-prefix route; the stable hostnames are live (CNAME + cert landed 2026-11-10, verified live 2026-11-20, task 5cb4a8fe)
  assert_log_contains "INVOKED: curl --fail --silent --show-error --max-time 10 https://sindustries-platform-staging.fly.dev/budget-api/health"
  # stable-fallback: provider URL is the documented path-prefix route; the stable hostnames are live (CNAME + cert landed 2026-11-10, verified live 2026-11-20, task 5cb4a8fe)
  assert_log_contains "INVOKED: curl --fail --silent --show-error --max-time 10 https://sindustries-platform-staging.fly.dev/content-scheduler-api/health"
  assert_log_contains "INVOKED: logs --app sindustries-platform-staging --no-tail"
done

echo "test: missing FLY_API_TOKEN fails preflight"
reset_log
set +e
unset FLY_API_TOKEN
PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api 2>&1
rc=$?
set -e
assert_eq "missing token exit code" "2" "$rc"
assert_log_absent "INVOKED: deploy"

echo "test: auto-post-worker smoke check tails logs"
reset_log
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true FLY_WORKER_STARTUP=1 PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" auto-post-worker --image registry/repo:def4567abc8901 2>&1
assert_eq "deploy worker exit code" "0" "$?"
assert_log_contains "INVOKED: logs --app sindustries-platform-staging --no-tail"
assert_log_contains "INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml --strategy canary --wait-timeout 600 --env GIT_COMMIT_SHA=def4567abc8901 --image registry/repo:def4567abc8901"

echo "test: platform deploys the consolidated app and smoke-checks all three services"
reset_log
FLY_API_TOKEN=stub FLY_WORKER_STARTUP=1 STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" platform --image registry/repo:aaaabbbbccccdddd 2>&1
assert_eq "deploy platform exit code" "0" "$?"
assert_log_contains "INVOKED: config validate --config infra/cloud/fly/platform.staging.fly.toml"
assert_log_contains "INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml --strategy canary --wait-timeout 600 --env GIT_COMMIT_SHA=aaaabbbbccccdddd --image registry/repo:aaaabbbbccccdddd"
assert_log_contains "INVOKED: releases --app sindustries-platform-staging --json"
assert_log_contains "INVOKED: machines list --app sindustries-platform-staging --json"
# All three service health routes are checked through the router's
# path-prefix routes on the provider hostname.
# stable-fallback: provider URL is the documented path-prefix route; the stable hostnames are live (CNAME + cert landed 2026-11-10, verified live 2026-11-20, task 5cb4a8fe)
assert_log_contains "INVOKED: curl --fail --silent --show-error --max-time 10 https://sindustries-platform-staging.fly.dev/tasks-api/health"
# stable-fallback: provider URL is the documented path-prefix route; the stable hostnames are live (CNAME + cert landed 2026-11-10, verified live 2026-11-20, task 5cb4a8fe)
assert_log_contains "INVOKED: curl --fail --silent --show-error --max-time 10 https://sindustries-platform-staging.fly.dev/budget-api/health"
# stable-fallback: provider URL is the documented path-prefix route; the stable hostnames are live (CNAME + cert landed 2026-11-10, verified live 2026-11-20, task 5cb4a8fe)
assert_log_contains "INVOKED: curl --fail --silent --show-error --max-time 10 https://sindustries-platform-staging.fly.dev/content-scheduler-api/health"
# And the auto-post worker, which has no HTTP route, is checked via its
# startup log line inside the consolidated Machine.
assert_log_contains "INVOKED: logs --app sindustries-platform-staging --no-tail"

echo "test: the platform deploy is opt-in — refused without STAGING_PLATFORM_DEPLOY_ENABLED"
# Every service name resolves to the consolidated platform app, so the
# opt-in applies to ALL of them: there is no service name that reaches
# the platform app without it (task 219fb673).
reset_log
set +e
FLY_API_TOKEN=stub PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" platform --image registry/repo:aaaabbbbccccdddd 2>&1
rc=$?
set -e
assert_eq "platform deploy without opt-in exit code" "2" "$rc"
assert_log_absent "INVOKED: deploy"

echo "test: the opt-in also applies to a service alias"
reset_log
set +e
FLY_API_TOKEN=stub PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api --image registry/repo:aaaabbbbccccdddd 2>&1
rc=$?
set -e
assert_eq "tasks-api deploy without opt-in exit code" "2" "$rc"
assert_log_absent "INVOKED: deploy"

echo "test: --env GIT_COMMIT_SHA uses local HEAD when no --image is given"
reset_log
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api 2>&1
assert_eq "deploy tasks-api (no image) exit code" "0" "$?"
HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
assert_log_contains "INVOKED: deploy --config infra/cloud/fly/platform.staging.fly.toml --strategy canary --wait-timeout 600 --env GIT_COMMIT_SHA=$HEAD_SHA"

echo "test: local-source deploy refuses a dirty worktree"
reset_log
touch "$DIRTY_SENTINEL"
set +e
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api --dry-run 2>&1
rc=$?
set -e
rm -f "$DIRTY_SENTINEL"
assert_eq "dirty source deploy exit code" "2" "$rc"
assert_log_absent "INVOKED: deploy"

echo "test: a non-git build context refuses the deploy (no version signal)"
reset_log
set +e
out="$(FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/nogit:$TMP/bin:$PATH" SIMULATED_REPO_ROOT="$REPO_ROOT" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api 2>&1)"
rc=$?
set -e
assert_eq "non-git source deploy exit code" "2" "$rc"
assert_output_contains "refusing to deploy without a version signal" "$out"
assert_log_absent "INVOKED: deploy"

echo "test: --dry-run prints deploy command and exits 0"
reset_log
FLY_API_TOKEN=stub STAGING_PLATFORM_DEPLOY_ENABLED=true PATH="$TMP/bin:$PATH" FLY_LOG="$TMP/fly.log" "$SCRIPT" tasks-api --dry-run --image registry/repo:abc1234def5678 2>&1
assert_eq "dry-run exit code" "0" "$?"
assert_log_absent "INVOKED: deploy"

echo
echo "OK — all bin/deploy tests passed"
