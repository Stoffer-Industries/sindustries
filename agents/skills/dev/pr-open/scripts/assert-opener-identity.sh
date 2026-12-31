#!/usr/bin/env bash
set -euo pipefail

# Verify the GitHub identity that will own a newly-created PR. This must run
# immediately before `gh pr create`; commit authorship and task assignee do not
# affect GitHub's PR owner.
#
# Two independent checks, because a login-only check is not enough:
#
#   1. the effective credential must authenticate as this agent's login; and
#   2. the credential must come from THIS agent's own profile, not another
#      agent's. A shared profile can hold the same login (Lox and Quinn both
#      used `quinnstoffer`), so "it logs in as the right user" does not mean
#      "it is the right agent's credential".
#
# Measured 2026-12-31 (task 36c77c05): PR #1335 was opened by `quinnstoffer`
# while every commit on it was `rowanstoffer`'s, because the opening pass ran
# `gh pr create` under another agent's profile and the opener guard was a
# documented-but-not-enforced step.

expected_login="${1:-}"
if [[ -z "${expected_login}" ]]; then
  printf 'usage: %s <expected-github-login>\n' "$0" >&2
  exit 64
fi

# 1. The effective login must be the expected one.
actual_login="$(gh api user --jq '.login')"
actual_login_lower="$(printf '%s' "${actual_login}" | tr '[:upper:]' '[:lower:]')"
expected_login_lower="$(printf '%s' "${expected_login}" | tr '[:upper:]' '[:lower:]')"
if [[ "${actual_login_lower}" != "${expected_login_lower}" ]]; then
  printf 'refusing PR creation: expected GitHub login %s, authenticated as %s\n' \
    "${expected_login}" "${actual_login}" >&2
  printf 'Fix the agent GitHub environment; do not retry with another agent token.\n' >&2
  exit 1
fi

# 2. The credential source must be this agent's own profile.
#
# The native per-agent identity (task 5a4aa3a2) injects GH_TOKEN plus a
# GH_CONFIG_DIR under the per-agent credential store; that is the sanctioned
# source. The legacy per-agent profiles live at $HOME/.config/gh-<agent>.
# Any OTHER `gh-<agent>` profile directory is another agent's credential.
expected_suffix="$(printf '%s' "${expected_login}" | tr '[:upper:]' '[:lower:]')"
expected_suffix="${expected_suffix%stoffer}"
expected_profile_name="gh-${expected_suffix}"
native_store="${HOME}/.openclaw/credentials/github/agents"

if [[ -n "${GH_CONFIG_DIR:-}" ]]; then
  config_dir="${GH_CONFIG_DIR%/}"
  config_name="$(basename "${config_dir}")"
  case "${config_dir}" in
    "${native_store}"/*)
      # Native per-agent credential store - the sanctioned source.
      ;;
    *)
      case "${config_name}" in
        gh-*)
          if [[ "${config_name}" != "${expected_profile_name}" ]]; then
            printf 'refusing PR creation: GH_CONFIG_DIR points at the %s profile, not this agent own profile %s\n' \
              "${config_name}" "${expected_profile_name}" >&2
            printf 'Fix the agent GitHub environment; do not retry with another agent token.\n' >&2
            exit 1
          fi
          ;;
      esac
      ;;
  esac
fi

printf 'GitHub opener identity verified: %s\n' "${actual_login}"
