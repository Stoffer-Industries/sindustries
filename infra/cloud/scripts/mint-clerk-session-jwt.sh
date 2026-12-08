#!/usr/bin/env bash
# mint-clerk-session-jwt.sh - product-neutral helper that mints a REAL Clerk
# session JWT for any user on the Clerk instance this environment talks to.
#
# Why this script exists: the only working recipe for minting a production
# Clerk session JWT lived inside a Supabase-RLS-specific test harness
# (run-clerk-rls-test.sh), so every product that needed an authenticated
# smoke test had to re-derive it - and got it wrong in different ways. The
# primitive is instance-wide (one Clerk instance serves budget-mobile,
# gymtrack, tasks and mission-control); only the script was product-shaped.
#
# The chain (production instances allow only this route - POST /v1/sessions
# is rejected with request_invalid_for_environment):
#   1. Backend API  POST https://api.clerk.com/v1/sign_in_tokens
#      -> short-lived sign-in ticket
#   2. Frontend API POST https://<frontend-api>/v1/client/sign_ins
#      -> a real session id
#      The body MUST be form-encoded. A JSON body returns HTTP 200 with
#      status=needs_identifier, which reads like a bad credential but is a
#      bad request shape.
#   3. Backend API  POST https://api.clerk.com/v1/sessions/<id>/tokens
#      -> the session JWT
#
# Usage:
#   mint-clerk-session-jwt.sh <user_id> [options]
#
# Options:
#   --frontend-api <host>  Clerk Frontend API host (default: $CLERK_FRONTEND_API,
#                          otherwise decoded from $CLERK_PUBLISHABLE_KEY)
#   --origin <url>         Origin header for step 2 (default: $CLERK_SIGN_IN_ORIGIN;
#                          optional - the request shape, not the header, is load-bearing)
#   --json                 Print {"userId","sessionId","jwt","issuer","expiresAt"}
#                          instead of the bare JWT
#   --revoke               Revoke the session after minting it
#   -h, --help             Show this help
#
# Requirements: CLERK_SECRET_KEY (sk_live_*/sk_test_*), curl, jq, node.
# Every Clerk call is bounded (--connect-timeout 15, --max-time 60): this
# helper is called from CI smoke tests on four products, so a hung Clerk API
# must fail the job instead of hanging it until the workflow timeout.
# The JWT goes to stdout and diagnostics go to stderr, so
# TOKEN="$(mint-clerk-session-jwt.sh user_xxx)" stays safe.
#
# Revoking a session does NOT invalidate an already-issued session JWT: those
# are stateless and expiry-bounded. Use a garbage bearer as the negative
# control, never revocation.

set -euo pipefail

usage() {
  # Print the header comment block: every line after the shebang until the
  # first line that is not a comment. The end is derived, not hardcoded, so
  # adding a header line cannot silently truncate the help output again.
  sed -n '2,$ { /^#/!q; s/^# \{0,1\}//p; }' "$0"
}

USER_ID=""
FRONTEND_API="${CLERK_FRONTEND_API:-}"
ORIGIN="${CLERK_SIGN_IN_ORIGIN:-}"
PRINT_JSON=0
REVOKE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --frontend-api)
      FRONTEND_API="${2:?--frontend-api needs a value}"
      shift 2
      ;;
    --origin)
      ORIGIN="${2:?--origin needs a value}"
      shift 2
      ;;
    --json)
      PRINT_JSON=1
      shift
      ;;
    --revoke)
      REVOKE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -n "$USER_ID" ]; then
        echo "ERROR: only one user id is accepted" >&2
        exit 2
      fi
      USER_ID="$1"
      shift
      ;;
  esac
done

if [ -z "$USER_ID" ]; then
  echo "ERROR: a Clerk user id (user_...) is required" >&2
  usage >&2
  exit 2
fi

if [ -z "${CLERK_SECRET_KEY:-}" ]; then
  echo "ERROR: CLERK_SECRET_KEY must be set" >&2
  exit 2
fi

for command_name in curl jq node; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "ERROR: required command is missing: $command_name" >&2
    exit 2
  fi
done

if ! [[ "$USER_ID" =~ ^user_[A-Za-z0-9]+$ ]]; then
  echo "ERROR: the Clerk user id must look like user_<alphanumeric>" >&2
  exit 2
fi

# Frontend API host resolution: flag > environment > publishable key payload.
# A publishable key is base64url of "<frontend-api>$", so it names the frontend
# API of the instance the app talks to.
if [ -z "$FRONTEND_API" ] && [ -n "${CLERK_PUBLISHABLE_KEY:-}" ]; then
  FRONTEND_API="$(node -e '
    const key = process.argv[1] || "";
    const body = key.includes("$") ? key.slice(key.indexOf("$") + 1) : key.split("_").slice(2).join("_");
    try {
      process.stdout.write(Buffer.from(body, "base64url").toString("utf8").replace(/\$$/, ""));
    } catch {
      process.exit(1);
    }
  ' "$CLERK_PUBLISHABLE_KEY" 2>/dev/null || true)"
fi

FRONTEND_API="${FRONTEND_API#https://}"
FRONTEND_API="${FRONTEND_API#http://}"
FRONTEND_API="${FRONTEND_API%%/*}"

if [ -z "$FRONTEND_API" ]; then
  echo "ERROR: the Clerk Frontend API host is unknown." >&2
  echo "  Pass --frontend-api <host> or set CLERK_FRONTEND_API (or CLERK_PUBLISHABLE_KEY)." >&2
  exit 2
fi

FRONTEND_BASE="https://$FRONTEND_API"

echo "-> Minting a Clerk sign-in ticket for $USER_ID" >&2
TICKET_JSON="$(
  jq -n --arg user_id "$USER_ID" '{user_id: $user_id, expires_in_seconds: 300}' |
    curl --fail --silent --show-error --connect-timeout 15 --max-time 60 -X POST \
      -H "Authorization: Bearer $CLERK_SECRET_KEY" \
      -H "Content-Type: application/json" \
      --data-binary @- \
      "https://api.clerk.com/v1/sign_in_tokens"
)"
TICKET="$(jq -er '.token' <<<"$TICKET_JSON")"

echo "-> Redeeming the ticket for a session on $FRONTEND_BASE" >&2
SIGN_IN_ARGS=(
  -X POST
  -H "Content-Type: application/x-www-form-urlencoded"
  --data-urlencode 'strategy=ticket'
  --data-urlencode "ticket=$TICKET"
)
if [ -n "$ORIGIN" ]; then
  SIGN_IN_ARGS+=(-H "Origin: $ORIGIN")
fi
if ! SIGN_IN_JSON="$(
  curl --fail --silent --show-error --connect-timeout 15 --max-time 60 \
    "${SIGN_IN_ARGS[@]}" "$FRONTEND_BASE/v1/client/sign_ins"
)"; then
  echo "ERROR: the sign-in redeem step was rejected by $FRONTEND_BASE." >&2
  echo "  A 403 here usually means the instance does not allow this Origin." >&2
  echo "  Pass --origin <url> (or set CLERK_SIGN_IN_ORIGIN) with an origin the" >&2
  echo "  instance allows, then re-run." >&2
  exit 1
fi

if ! SESSION_ID="$(jq -er '.response.created_session_id' <<<"$SIGN_IN_JSON" 2>/dev/null)"; then
  echo "ERROR: the sign-in did not complete. Server response:" >&2
  echo "$SIGN_IN_JSON" >&2
  echo "  A 200 with status=needs_identifier means the REQUEST SHAPE is wrong" >&2
  echo "  (the body must be form-encoded), not that the credential is wrong." >&2
  exit 1
fi

echo "-> Minting a session JWT for session $SESSION_ID" >&2
TOKEN_JSON="$(
  curl --fail --silent --show-error --connect-timeout 15 --max-time 60 -X POST \
    -H "Authorization: Bearer $CLERK_SECRET_KEY" \
    -H "Content-Type: application/json" \
    "https://api.clerk.com/v1/sessions/$SESSION_ID/tokens"
)"
JWT="$(jq -er '.jwt' <<<"$TOKEN_JSON")"

# Fail closed on a token that is not the one that was asked for.
TOKEN_TO_CHECK="$JWT" EXPECTED_SUB="$USER_ID" EXPECTED_ISSUER="$FRONTEND_BASE" node <<'NODE'
const payload = process.env.TOKEN_TO_CHECK.split('.')[1];
const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
const normalize = (value) => String(value || '').replace(/\/$/, '');
if (claims.sub !== process.env.EXPECTED_SUB) {
  throw new Error('the minted token subject does not match the requested user');
}
if (claims.role !== 'authenticated') {
  throw new Error('the minted token is missing role=authenticated');
}
if (normalize(claims.iss) !== normalize(process.env.EXPECTED_ISSUER)) {
  throw new Error(
    'the minted token issuer (' + claims.iss + ') does not match ' + process.env.EXPECTED_ISSUER
  );
}
NODE

EXPIRES_AT="$(TOKEN_TO_CHECK="$JWT" node -e '
  const payload = process.env.TOKEN_TO_CHECK.split(".")[1];
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  process.stdout.write(claims.exp ? String(claims.exp) : "");
' 2>/dev/null || echo '')"

if [ "$REVOKE" = "1" ]; then
  curl --fail --silent --show-error --connect-timeout 15 --max-time 60 -X POST \
    -H "Authorization: Bearer $CLERK_SECRET_KEY" \
    "https://api.clerk.com/v1/sessions/$SESSION_ID/revoke" >/dev/null || true
  echo "-> Revoked session $SESSION_ID (an already-issued JWT stays valid until it expires)" >&2
fi

if [ "$PRINT_JSON" = "1" ]; then
  jq -n \
    --arg userId "$USER_ID" \
    --arg sessionId "$SESSION_ID" \
    --arg jwt "$JWT" \
    --arg issuer "$FRONTEND_BASE" \
    --arg expiresAt "$EXPIRES_AT" \
    '{userId: $userId, sessionId: $sessionId, jwt: $jwt, issuer: $issuer, expiresAt: $expiresAt}'
else
  printf '%s\n' "$JWT"
fi
