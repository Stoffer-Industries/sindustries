#!/usr/bin/env bash
set -euo pipefail

# All repository-owned `gog` subprocesses must enter through this wrapper.
# Keep proxy policy here so Python, Go, and shell callers cannot drift apart
# again — same contract as the sibling `github-cli.sh`, with one deliberate
# superset: this wrapper also strips ALL_PROXY / all_proxy, which
# `github-cli.sh` leaves in place. The superset is the safer behaviour, so
# do not narrow it to match the sibling exactly.

# ---------------------------------------------------------------------------
# Why `gog` must not traverse the secret-egress proxy (2026-10-26)
#
# The OpenClaw secret-egress proxy intercepts TLS and presents a MITM leaf
# certificate that is missing the Authority Key Identifier extension.
#
# `gog` is a Go binary built with cgo, so on macOS it validates the chain with
# the platform verifier (Security.framework). The platform verifier does NOT
# read SSL_CERT_FILE / CURL_CA_BUNDLE / NODE_EXTRA_CA_CERTS — the trust
# bundle every other client on this host uses — and the proxy's root CA is not
# installed in any macOS keychain. Result: every `gog` call fails at the
# OAuth token refresh with
#
#   tls: failed to verify certificate: x509: "oauth2.googleapis.com"
#   certificate is not trusted
#
# `gh` is unaffected because it is a pure-Go (CGO_ENABLED=0) build that loads
# roots from SSL_CERT_FILE, and `github-cli.sh` strips the proxy anyway.
#
# `gog` authenticates with its own OAuth tokens from the local keyring and
# never needs destination-bound secret sentinels, so there is no reason for it
# to traverse the secret-egress proxy. Strip the proxy env vars, exactly as
# `github-cli.sh` does, rather than weakening TLS verification.
#
# Do NOT "fix" this by installing the proxy CA into the macOS system keychain
# or by clearing TLS verification flags — both broaden trust to defeat the
# defect instead of removing the unnecessary hop.
# ---------------------------------------------------------------------------

unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy

# ---------------------------------------------------------------------------
# Calendar listings default to `--max 10` PER CALENDAR and truncate SILENTLY:
# no error, exit 0, and the OLDEST ten events win, so a multi-day window
# silently loses the later days. The Morning Brief cron is built on exactly
# that call, so its calendar section has been short.
#
# The fix is `--max 250 --all-pages`, and it is applied HERE - at the one
# entry point every repo-owned `gog` call goes through - so no future caller
# can inherit the truncation.
#
# It is applied to CALENDAR listing commands ONLY, and only when the caller
# did not set the flags itself: `drive` and `contacts` reject `--all-pages`
# outright ("unknown flag --all-pages"), so this must never be global.
# ---------------------------------------------------------------------------
_gog_args=("$@")
_gog_group=""
for _gog_arg in "${_gog_args[@]:0:2}"; do
  case "${_gog_arg}" in
    -*) continue ;;
    *) _gog_group="${_gog_arg}"; break ;;
  esac
done

if [[ "${_gog_group}" == "calendar" || "${_gog_group}" == "cal" ]]; then
  _gog_has_paging=0
  for _gog_arg in "${_gog_args[@]}"; do
    case "${_gog_arg}" in
      --max|--max=*|--all-pages) _gog_has_paging=1; break ;;
    esac
  done
  if [[ "${_gog_has_paging}" == "0" ]]; then
    _gog_args+=(--max 250 --all-pages)
  fi
fi

exec gog "${_gog_args[@]}"
