#!/usr/bin/env bash
# gh-with-agent-token.sh — per-agent GitHub CLI shim (task b0d1b42e).
#
# Problem: a bare `GITHUB_TOKEN` exported by a parent process silently
# overrides an agent's per-agent `GH_CONFIG_DIR` identity because `gh`'s
# credential-resolution order treats env vars as authoritative. The five most
# recent occurrences (2026-09-08 / 09-10 / 09-10 / 09-12 / 09-12 / 09-13) all
# needed close+reopen or an explicit `unset GITHUB_TOKEN GH_TOKEN` workaround.
# Pattern-slug: `ambient-gh-token-overrides-profile`.
#
# This shim wraps `gh` so each agent's `gh` invocation authenticates as that
# agent's own identity by (a) unsetting the bare `GITHUB_TOKEN` / `GH_TOKEN`
# in the child environment, (b) scoping `GH_CONFIG_DIR` to the agent, and
# (c) re-exporting the per-agent token as `GH_TOKEN` when one is provided.
#
# WRITE IDENTITY GATE (task b1d98dc5, evidence: PR #1354).
#
# **UNSAFE ON THIS HOST:** `env -u GH_TOKEN -u GITHUB_TOKEN gh ...` WITHOUT
# `GH_CONFIG_DIR` is not a safe way to drop an ambient credential. It strips
# the token AND leaves `GH_CONFIG_DIR` unset, so `gh` falls back to the
# DEFAULT profile `~/.config/gh` — a profile whose account is NOT the calling
# agent's own. Measured live on 2027-01-01 with the profile dir unset
# (`env -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR gh api user --jq .login`)
# that default profile resolves to `quinnstoffer`; at the time of the #1354
# incident (2026-12-31T22:41Z) it also resolved to `quinnstoffer`. Which
# account the default profile holds is beside the point: it is never the
# agent's own account, so a write that lands there acts as somebody else.
# That is exactly how PR #1354 (author + assignee `rowanstoffer`) landed with
# `merged actor=quinnstoffer` on merge commit `d67dcd83`.
#
# Two defects are closed here:
#
#   1. An ambient `GH_TOKEN` / `GITHUB_TOKEN` makes `GH_CONFIG_DIR` a NO-OP —
#      `gh` prefers the environment token over the selected profile's
#      credential, so a "scoped" profile is never even consulted. Every
#      invocation here unsets both ambient variables in the child env.
#   2. A write that falls back to the DEFAULT profile acts as the default
#      account. BEFORE any write this shim resolves the per-agent profile
#      `~/.config/gh-<agent>` for EVERY agent, asserts the acting account
#      (`gh api user --jq .login`) equals that agent's expected login, and
#      FAILS CLOSED (non-zero exit, no write) when the profile is missing or
#      the account differs. A missing profile is REPORTED, never silently
#      replaced by the default profile.
#
# `~/.config/gh-lox` does not exist yet (provisioning is task f09d9c62), so
# Lox's writes fail closed with that pointer until the profile is provisioned.
#
# Quinn is included because her dedicated `gh-quinn` profile is the source of
# truth. Lox has no GitHub profile and must not inherit a parent credential.
#
# Sourcing: each agent's session-init sources this file. The implementation is
# deliberately compatible with both bash and zsh because macOS loads it from
# ~/.zshenv. It must not mutate the caller's shell options. Tests live at
# `agents/lib/tests/test_gh_with_agent_token.sh` with a stubbed `gh` on PATH.

# Allow-list of agents whose `gh` calls this shim re-scopes. Unknown agents and
# agents without a dedicated profile fail closed instead of silently
# impersonating the host's default account: a WRITE is refused when the agent
# identity cannot be resolved at all, and when it can be resolved but has no
# profile of its own.
# Detect the calling agent. Resolution order:
#   1. `GH_SHIM_AGENT` env var (explicit override; tests use this).
#   2. `OPENCLAW_AGENT_ID` when the runtime exposes it directly.
#   3. The agent segment in Codex's per-agent `CODEX_HOME`.
#   4. `AGENT_ID` as a legacy fallback.
# Returns empty when no agent can be resolved — callers fall through to
# `command gh` unchanged.
__gh_shim_resolve_agent() {
  if [[ -n "${GH_SHIM_AGENT:-}" ]]; then
    printf '%s\n' "${GH_SHIM_AGENT}"
    return 0
  fi
  if [[ -n "${OPENCLAW_AGENT_ID:-}" ]]; then
    printf '%s\n' "${OPENCLAW_AGENT_ID}"
    return 0
  fi
  if [[ -n "${CODEX_HOME:-}" ]]; then
    case "${CODEX_HOME}" in
      */.openclaw/agents/*/agent/codex-home*)
        local codex_agent="${CODEX_HOME#*/.openclaw/agents/}"
        codex_agent="${codex_agent%%/*}"
        if [[ -n "${codex_agent}" ]]; then
          printf '%s\n' "${codex_agent}"
          return 0
        fi
        ;;
    esac
  fi
  if [[ -n "${AGENT_ID:-}" ]]; then
    printf '%s\n' "${AGENT_ID}"
    return 0
  fi
  return 1
}

# Returns success when the resolved agent is in the allow-list.
__gh_shim_agent_allowed() {
  local agent
  agent="$(__gh_shim_resolve_agent || true)"
  if [[ -z "${agent}" ]]; then
    return 1
  fi
  case "${agent}" in
    quinn|rowan|ash|ivy) return 0 ;;
    *) return 1 ;;
  esac
}

# The GitHub login each agent's own per-agent profile must resolve to.
# Used by the write identity gate. `lox` is listed even though its profile is
# not provisioned yet: the gate must fail closed and REPORT the missing
# profile rather than fall back to the default profile's account.
__gh_shim_expected_login() {
  case "${1:-}" in
    quinn) printf 'quinnstoffer\n' ;;
    rowan) printf 'rowanstoffer\n' ;;
    ash)   printf 'ashstoffer\n' ;;
    ivy)   printf 'ivystoffer\n' ;;
    lox)   printf 'loxstoffer\n' ;;
    *)     return 1 ;;
  esac
}

# The per-agent gh profile directory for EVERY agent (not only the
# allow-listed ones).
__gh_shim_profile_dir() {
  printf '%s\n' "${HOME}/.config/gh-${1:-}"
}

# True when the gh invocation mutates something. Reads are not identity-gated
# so the check costs one extra round trip only where a write can happen.
# Conservative on purpose: an unclassified command is treated as a write.
__gh_shim_is_write_command() {
  local cmd="${1:-}" sub="${2:-}" a
  case "${cmd}" in
    pr)
      case "${sub}" in
        create|merge|close|reopen|ready|edit|comment|review|lock|unlock|update-branch) return 0 ;;
      esac ;;
    issue)
      case "${sub}" in
        create|close|reopen|edit|comment|transfer|lock|unlock|pin|unpin) return 0 ;;
      esac ;;
    release)  case "${sub}" in create|edit|upload|delete) return 0 ;; esac ;;
    repo)     case "${sub}" in create|edit|delete|rename|archive) return 0 ;; esac ;;
    gist)     case "${sub}" in create|edit|delete) return 0 ;; esac ;;
    label)    case "${sub}" in create|edit|delete) return 0 ;; esac ;;
    secret)   case "${sub}" in set|delete) return 0 ;; esac ;;
    variable) case "${sub}" in set|delete) return 0 ;; esac ;;
    workflow) case "${sub}" in run|enable|disable) return 0 ;; esac ;;
    ruleset)  case "${sub}" in create|update|delete) return 0 ;; esac ;;
    cache)    case "${sub}" in delete) return 0 ;; esac ;;
    git-push) return 0 ;;
    api)
      # `gh api` mutates when a method, a field, a request body, or a GraphQL
      # mutation is present. A bare `gh api <path>` defaults to GET and stays
      # a read, but `gh api <path> --input <file>` POSTs even with NO method
      # flag (measured on this host 2027-01-01:
      # `gh api --verbose <path> --input body.json` -> `> POST <path>`), so
      # `--input` counts as a write. An explicit `--method GET` is a read;
      # anything else is a write.
      local api_arg api_method="" api_next_is_method=0
      for api_arg in "$@"; do
        if [[ "${api_next_is_method}" -eq 1 ]]; then
          api_method="$(printf '%s' "${api_arg}" | tr '[:upper:]' '[:lower:]')"
          api_next_is_method=0
          continue
        fi
        case "${api_arg}" in
          -X|--method) api_next_is_method=1 ;;
          --method=*) api_method="$(printf '%s' "${api_arg#--method=}" | tr '[:upper:]' '[:lower:]')" ;;
          --input|--input=*|-f|--field|-F|--raw-field) return 0 ;;
          *mutation*) return 0 ;;
        esac
      done
      # A trailing `-X`/`--method` with no value is malformed; refuse to
      # guess and treat it as a write.
      if [[ "${api_next_is_method}" -eq 1 ]]; then
        return 0
      fi
      case "${api_method}" in
        get|"") return 1 ;;
        *) return 0 ;;
      esac ;;
  esac
  return 1
}

# BEFORE any write: resolve the per-agent profile, assert the acting account
# is that agent's own login, and fail closed (no write) when the profile is
# missing or the account differs. The assertion runs under exactly the env the
# write will run under, so it reports the identity the write would really use.
__gh_shim_assert_write_identity() {
  local agent="${1:-}" wrapper="${2:-}" expected profile actual token_var token_value
  if [[ -z "${agent}" ]]; then
    printf 'gh-with-agent-token: refusing write: agent identity could not be resolved — set GH_SHIM_AGENT=<agent> (or OPENCLAW_AGENT_ID / CODEX_HOME / AGENT_ID) so the write can be proved to act as that agent\n' >&2
    return 1
  fi
  expected="$(__gh_shim_expected_login "${agent}" || true)"
  if [[ -z "${expected}" ]]; then
    printf 'gh-with-agent-token: refusing write: no expected GitHub login is registered for agent %s\n' "${agent}" >&2
    return 1
  fi
  profile="$(__gh_shim_profile_dir "${agent}")"
  if [[ ! -d "${profile}" ]]; then
    printf 'gh-with-agent-token: refusing write: per-agent gh profile %s is missing for agent %s (expected account %s). Provision that profile — do NOT fall back to the default profile %s (default account: quinnstoffer). Provisioning is tracked in task f09d9c62.\n' \
      "${profile}" "${agent}" "${expected}" "${HOME}/.config/gh" >&2
    return 1
  fi

  token_var="$(printf '%s' "${agent}" | tr '[:lower:]' '[:upper:]')_GITHUB_TOKEN"
  token_value="$(command printenv "${token_var}" 2>/dev/null || true)"

  actual="$(env -u GITHUB_TOKEN -u GH_TOKEN \
      GH_CONFIG_DIR="${profile}" \
      OPENCLAW_GH_TOKEN="${token_value}" \
      "${wrapper}" api user --jq .login 2>/dev/null || true)"
  # `gh api user --jq .login` prints exactly one line: the login. Take the last
  # non-empty line so a wrapper that prints extra context does not defeat the
  # comparison.
  actual="$(printf '%s\n' "${actual}" | grep -v '^[[:space:]]*$' | tail -n 1 || true)"
  actual="$(printf '%s' "${actual}" | tr -d '[:space:]')"
  if [[ -z "${actual}" ]]; then
    printf 'gh-with-agent-token: refusing write: could not resolve the acting GitHub account for agent %s from profile %s\n' "${agent}" "${profile}" >&2
    return 1
  fi
  if [[ "${actual}" != "${expected}" ]]; then
    printf 'gh-with-agent-token: refusing write: acting account %s does not match the expected account %s for agent %s (profile %s)\n' \
      "${actual}" "${expected}" "${agent}" "${profile}" >&2
    return 1
  fi
  return 0
}

# Refuse to pass an ambient credential through an unresolved or unsupported
# agent identity. Passing through here is how a Rowan heartbeat can open a PR
# as Quinn. The caller must select a dedicated profile or approved lobster
# credential explicitly.
__gh_shim_refuse_ambient() {
  if [[ -n "${GITHUB_TOKEN:-${GH_TOKEN:-}}" ]]; then
    printf 'gh-with-agent-token: refusing ambient GITHUB_TOKEN/GH_TOKEN because agent identity is not scoped\n' >&2
    return 1
  fi
  return 0
}

__gh_shim_shared_wrapper() {
  local source_path="${BASH_SOURCE[0]:-}"
  if [[ -z "${source_path}" && -n "${ZSH_VERSION:-}" ]]; then
    source_path="${SHIM:-$0}"
  fi
  if [[ "${source_path}" == */* ]]; then
    local candidate
    candidate="$(cd "$(dirname "${source_path}")" && pwd)/github-cli.sh"
    if [[ -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  fi
  printf '%s\n' "${HOME}/.openclaw/workspace/agents/lib/github-cli.sh"
}

# The wrapper itself. Invoked as `gh <args...>` after the function below is
# exported by sourcing.
gh() {
  local wrapper
  wrapper="$(__gh_shim_shared_wrapper)"

  # WRITE IDENTITY GATE — runs for EVERY agent, allow-listed or not, before
  # any write. A write that cannot prove it acts as the resolved agent never
  # runs (task b1d98dc5, PR #1354).
  local agent
  agent="$(__gh_shim_resolve_agent || true)"
  if __gh_shim_is_write_command "$@"; then
    # FAIL CLOSED when the agent identity cannot be resolved. There is no
    # expected login, no profile and therefore no way to prove which account
    # the write would act as — so the write is refused rather than allowed to
    # fall through to the default profile's account (task b1d98dc5, the #1354
    # failure mode).
    if [[ -z "${agent}" ]]; then
      printf 'gh-with-agent-token: refusing write: agent identity could not be resolved — set GH_SHIM_AGENT=<agent> (or OPENCLAW_AGENT_ID / CODEX_HOME / AGENT_ID) so the write can be proved to act as that agent\n' >&2
      return 1
    fi
    __gh_shim_assert_write_identity "${agent}" "${wrapper}" || return 1
  fi

  if ! __gh_shim_agent_allowed; then
    __gh_shim_refuse_ambient || return 1
    "${wrapper}" "$@"
    return $?
  fi

  local agent
  agent="$(__gh_shim_resolve_agent)"
  local -r agent_upper="$(printf '%s' "${agent}" | tr '[:lower:]' '[:upper:]')"
  local -r token_var="${agent_upper}_GITHUB_TOKEN"
  # `printenv` is portable across bash and zsh. Bash's `${!name}` indirect
  # expansion aborts in zsh with "bad substitution".
  local token_value
  token_value="$(command printenv "${token_var}" 2>/dev/null || true)"

  if [[ -z "${token_value}" ]]; then
    # Per-agent token missing — unset ambient token overrides but keep the
    # resolved agent's config directory. This lets `gh` use that profile's
    # own keyring credential instead of silently falling through to the host's
    # default Quinn profile. `env` runs the target in a fresh subprocess, so
    # there is no function table to bypass — call `gh` directly, not the bash
    # builtin `command` (which is not an executable on Linux).
    env -u GITHUB_TOKEN -u GH_TOKEN \
        GH_CONFIG_DIR="${HOME}/.config/gh-${agent}" \
        "${wrapper}" "$@"
    return $?
  fi

  env -u GITHUB_TOKEN -u GH_TOKEN \
      GH_CONFIG_DIR="${HOME}/.config/gh-${agent}" \
      OPENCLAW_GH_TOKEN="${token_value}" \
      "${wrapper}" "$@"
}

# Direct alias — scripts that need to bypass the function (e.g. to escape a
# wrapper for a single call) can use `command gh-with-agent-token` or call
# this alias directly via `gh-with-agent-token`.
gh-with-agent-token() {
  gh "$@"
}

# Export functions only in bash. In zsh, `export -f` prints function bodies to
# stdout instead of exporting them, polluting every shell startup.
if [[ -n "${BASH_VERSION:-}" ]]; then
  export -f gh gh-with-agent-token 2>/dev/null || true
  export -f __gh_shim_resolve_agent __gh_shim_agent_allowed __gh_shim_refuse_ambient __gh_shim_shared_wrapper 2>/dev/null || true
  export -f __gh_shim_expected_login __gh_shim_profile_dir __gh_shim_is_write_command __gh_shim_assert_write_identity 2>/dev/null || true
fi

# Self-test hook — when `gh-with-agent-token.sh` is invoked as a command (not
# sourced), print the resolved agent and exit 0. This makes the file safely
# executable in isolation and provides a smoke check in production shells.
if [[ -n "${BASH_VERSION:-}" && "${BASH_SOURCE:-}" == "${0}" ]]; then
  if agent="$(__gh_shim_resolve_agent 2>/dev/null)"; then
    printf 'agent=%s allowed=%s\n' "${agent}" "$(__gh_shim_agent_allowed && echo yes || echo no)"
  else
    printf 'agent=<unresolved> allowed=no\n'
  fi
  exit 0
fi
