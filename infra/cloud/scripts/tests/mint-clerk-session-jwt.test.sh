#!/usr/bin/env bash
# Contract test for infra/cloud/scripts/mint-clerk-session-jwt.sh.
#
# The request shape is load-bearing: a JSON body to /v1/client/sign_ins
# returns HTTP 200 with status=needs_identifier, which reads like a bad
# credential but is a bad request. This test stubs curl and proves the
# shape, the failure modes and the output contract with no network egress
# and no credentials.
#
# It also pins the two traps the recipe kept hitting:
#   - the sign-in redeem step must be form-encoded, never JSON
#   - a 200 whose body says needs_identifier is a request-shape failure,
#     not a missing-credential failure

set -euo pipefail

REPO_ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
SCRIPT="$REPO_ROOT/infra/cloud/scripts/mint-clerk-session-jwt.sh"
STUB_DIR="$(mktemp -d)"
trap 'rm -rf "$STUB_DIR"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

[ -x "$SCRIPT" ] || fail "the helper must be executable"

cat > "$STUB_DIR/curl" <<'STUB'
#!/usr/bin/env bash
LOG="${STUB_LOG:?}"
printf '%s\n' "$*" >> "$LOG"
url="${!#}"
case "$url" in
  *sign_in_tokens)
    echo '{"token":"ticket_stub"}'
    ;;
  *client/sign_ins)
    if [ "${STUB_MODE:-}" = "needs_identifier" ]; then
      echo '{"response":{"object":"sign_in_attempt","status":"needs_identifier"}}'
    else
      echo '{"response":{"object":"sign_in_attempt","status":"complete","created_session_id":"sess_stub"}}'
    fi
    ;;
  *sessions/sess_stub/tokens)
    payload="$(printf '{"sub":"%s","role":"authenticated","iss":"%s","exp":%s}' \
      "${STUB_USER_ID}" "${STUB_ISSUER}" "${STUB_EXP}")"
    encoded="$(printf '%s' "$payload" | base64 | tr -d '\n' | tr '+/' '-_' | tr -d '=')"
    printf '{"jwt":"header.%s.sig"}' "$encoded"
    ;;
  *revoke)
    echo '{}'
    ;;
  *)
    echo '{}'
    ;;
esac
STUB
chmod +x "$STUB_DIR/curl"

export STUB_LOG="$STUB_DIR/curl.log"
export STUB_USER_ID="user_stubuser"
export STUB_ISSUER="https://clerk.example.test"
export STUB_EXP="2000000000"

echo "-> argument and credential handling"
if ! "$SCRIPT" --help >/dev/null 2>&1; then
  fail "--help must exit 0"
fi
if "$SCRIPT" >/dev/null 2>&1; then
  fail "a missing user id must fail"
fi
if "$SCRIPT" not-a-user-id >/dev/null 2>&1; then
  fail "a malformed user id must fail"
fi
if CLERK_SECRET_KEY="" "$SCRIPT" user_stubuser >/dev/null 2>&1; then
  fail "a missing CLERK_SECRET_KEY must fail"
fi

echo "-> the happy path prints the session JWT"
: > "$STUB_LOG"
JWT="$(
  PATH="$STUB_DIR:$PATH" \
    CLERK_SECRET_KEY="sk_test_stub" \
    "$SCRIPT" "$STUB_USER_ID" --frontend-api clerk.example.test 2>/dev/null
)"
case "$JWT" in
  header.*.sig) ;;
  *) fail "the helper must print the session JWT on stdout" ;;
esac

echo "-> the sign-in redeem step is form-encoded, never JSON"
grep -q "client/sign_ins" "$STUB_LOG" || fail "the helper must redeem the ticket"
grep -q "Content-Type: application/x-www-form-urlencoded" "$STUB_LOG" \
  || fail "the sign-in redeem step must send a form-encoded body"
if grep "client/sign_ins" "$STUB_LOG" | grep -q "Content-Type: application/json"; then
  fail "the sign-in redeem step must not send a JSON body"
fi
grep -q "strategy=ticket" "$STUB_LOG" || fail "the redeem step must use the ticket strategy"

echo "-> the ticket step is a JSON body against the Backend API"
grep -q "sign_in_tokens" "$STUB_LOG" || fail "the helper must mint a sign-in ticket"
grep -q "Content-Type: application/json" "$STUB_LOG" \
  || fail "the sign-in ticket step must send a JSON body"

echo "-> --json prints the structured record"
: > "$STUB_LOG"
RECORD="$(
  PATH="$STUB_DIR:$PATH" \
    CLERK_SECRET_KEY="sk_test_stub" \
    "$SCRIPT" "$STUB_USER_ID" --frontend-api clerk.example.test --json 2>/dev/null
)"
for key in userId sessionId jwt issuer expiresAt; do
  echo "$RECORD" | jq -e --arg key "$key" 'has($key)' >/dev/null \
    || fail "--json output must contain $key"
done
echo "$RECORD" | jq -e --arg user "$STUB_USER_ID" '.userId == $user' >/dev/null \
  || fail "--json output must name the requested user"
echo "$RECORD" | jq -e '.jwt | startswith("header.")' >/dev/null \
  || fail "--json output must carry the session JWT"

echo "-> a needs_identifier response is reported as a request-shape failure"
: > "$STUB_LOG"
if PATH="$STUB_DIR:$PATH" STUB_MODE=needs_identifier CLERK_SECRET_KEY="sk_test_stub" \
  "$SCRIPT" "$STUB_USER_ID" --frontend-api clerk.example.test >/dev/null 2>"$STUB_DIR/err.txt"; then
  fail "a needs_identifier response must fail the helper"
fi
grep -qi "form-encoded" "$STUB_DIR/err.txt" \
  || fail "the failure must name the request shape, not the credential"

echo "-> an unknown frontend api is refused instead of guessed"
if env -u CLERK_PUBLISHABLE_KEY -u CLERK_FRONTEND_API CLERK_SECRET_KEY="sk_test_stub" \
  "$SCRIPT" "$STUB_USER_ID" >/dev/null 2>&1; then
  fail "the helper must refuse to guess the Frontend API host"
fi

echo "PASS: mint-clerk-session-jwt.sh keeps the request shape and the failure contract"
