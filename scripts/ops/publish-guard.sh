#!/usr/bin/env bash
# Publish guard — refuse to carry local scratch or daily memory into this repo.
#
# Task b96af03b (AC2). The publish path that staged `.openclaw/tmp` (including
# two depot TLS private keys) and `memory/YYYY-MM-DD.md` into the PUBLIC
# `Stoffer-Industries/sindustries` repo on 2026-12-15 was unguarded: the
# `.gitignore` rules are a convention, and a convention does not stop
# `git add -f`, a programmatic `git add <path>`, or `git commit -a` of an
# already-tracked path. This script is the SOURCE-LEVEL rule: it resolves the
# exact set of paths that is about to be published, refuses (non-zero exit,
# offending path named) and DROPS the offending paths so they cannot reach the
# commit or the push.
#
# Modes:
#   --staged   (default) resolve the staged path set; drop and refuse any
#              path under a guarded prefix. This is the commit-time gate.
#   --push     resolve the paths carried by the commits about to be pushed;
#              refuse the push if any of them is under a guarded prefix. This
#              is the publish-time gate, and it holds even on a checkout whose
#              hooks were never installed.
#
# Rules:
#   * WHOLE TREES. `.openclaw/foo` (outside `tmp/`) is exactly the case the
#     pre-2026-12-30 `.gitignore` missed, and `memory/` was not covered at
#     all. The prefixes are matched on path components, not on substrings.
#   * FAIL CLOSED. An unreadable or unknown path set is a REFUSAL, not a
#     pass. A guard that can be bypassed by making it unable to decide is not
#     a guard.
#   * NO ALLOW-LIST. The allow-list is intentionally empty. A path that must
#     be published gets its own explicit rule in a later task, not an
#     exception carved here.
#
# Exit codes:
#   0  nothing guarded is staged / about to be pushed
#   1  refusal: a guarded path was found (and dropped, in --staged mode)
#   2  the path set could not be resolved (fail closed)
#   5  invalid usage
#
# Usage: publish-guard.sh [--staged | --push]

set -euo pipefail

MODE="staged"

usage() {
  cat <<'EOF'
usage: publish-guard.sh [--staged | --push]

  --staged   resolve the staged path set, drop and refuse guarded paths
             (the commit-time gate)
  --push     resolve the paths carried by the commits about to be pushed and
             refuse the push if any of them is guarded (the publish-time gate)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --staged)
      MODE="staged"
      shift
      ;;
    --push)
      MODE="push"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "publish-guard: unknown argument: $1" >&2
      usage >&2
      exit 5
      ;;
  esac
done

# The guarded path prefixes. Whole trees, matched on path components.
GUARDED_PREFIXES=(".openclaw" "memory")

# is_guarded_path <path> -> 0 when the path is inside a guarded tree.
is_guarded_path() {
  local path="$1"
  local prefix
  for prefix in "${GUARDED_PREFIXES[@]}"; do
    case "$path" in
      "$prefix" | "$prefix"/*)
        return 0
        ;;
    esac
  done
  return 1
}

refuse_unresolved() {
  echo "publish-guard: could not resolve the path set to publish - REFUSING (fail closed)" >&2
  echo "  A guard that cannot decide must not pass. Fix the repository state and retry." >&2
  exit 2
}

# ---------------------------------------------------------------------------
# Commit-time gate: resolve the staged path set, drop the offenders, refuse.
# ---------------------------------------------------------------------------
guard_staged() {
  local tmp_paths
  tmp_paths="$(mktemp "${TMPDIR:-/tmp}/publish-guard-paths.XXXXXX")"
  trap 'rm -f "$tmp_paths"' EXIT

  # NUL-separated so a path containing whitespace or a newline cannot split
  # into two paths. A non-zero exit here means the index could not be read,
  # which is a refusal, not an empty path set.
  if ! git diff --cached --name-only -z >"$tmp_paths"; then
    refuse_unresolved
  fi

  local offenders=()
  local path
  while IFS= read -r -d '' path; do
    [ -n "$path" ] || continue
    if is_guarded_path "$path"; then
      offenders+=("$path")
    fi
  done <"$tmp_paths"

  if [ "${#offenders[@]}" -eq 0 ]; then
    echo "publish-guard: no scratch or daily-memory path is staged (${MODE} mode)"
    exit 0
  fi

  echo "publish-guard: REFUSING - ${#offenders[@]} guarded path(s) are staged:" >&2
  for path in "${offenders[@]}"; do
    echo "  $path" >&2
  done
  echo "  These paths carry local agent scratch and daily memory into a PUBLIC repo." >&2
  echo "  They are being dropped from the index; nothing else is changed." >&2

  # Drop the offenders from the index so they cannot reach the commit. The
  # working tree is left untouched: the files stay on disk, untracked.
  local dropped=0
  for path in "${offenders[@]}"; do
    if git restore --staged -- "$path" 2>/dev/null; then
      dropped=1
    elif git reset -q HEAD -- "$path" 2>/dev/null; then
      dropped=1
    else
      echo "publish-guard: could not drop $path from the index" >&2
    fi
  done

  if [ "$dropped" -ne 1 ]; then
    echo "publish-guard: REFUSING - the guarded paths could not be dropped" >&2
    exit 1
  fi

  echo "publish-guard: dropped ${#offenders[@]} guarded path(s) from the index" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Publish-time gate: refuse to push commits that carry a guarded path.
# ---------------------------------------------------------------------------
ZERO_SHA="0000000000000000000000000000000000000000"

# resolve_default_base <sha> -> prints a merge-base commit sha on stdout and
# returns 0, or returns 1 when no remote-tracking default branch exists /
# shares history with <sha>. There is no remote SHA to diff against for a
# brand-new ref (or a manual invocation with no configured upstream), so a
# REMOTE-TRACKING default branch is the next best "already known-good"
# boundary - never the dawn of local history.
#
# Only remote-tracking refs (origin/main, origin/master) count: a bare local
# "main"/"master" branch is not provably already on the remote - it could be
# the very branch being pushed (a brand-new repo's first push of main, where
# nothing is yet known-good) or an un-pushed local alias, and treating it as
# a safe boundary would merge-base a branch against itself and silently
# waive the scan.
resolve_default_base() {
  local sha="$1"
  local candidate base
  for candidate in origin/main origin/master; do
    if git rev-parse --verify --quiet "$candidate" >/dev/null 2>&1; then
      if base="$(git merge-base "$sha" "$candidate" 2>/dev/null)" && [ -n "$base" ]; then
        printf '%s\n' "$base"
        return 0
      fi
    fi
  done
  return 1
}

guard_push() {
  local tmp_objects tmp_stdin
  tmp_objects="$(mktemp "${TMPDIR:-/tmp}/publish-guard-objects.XXXXXX")"
  tmp_stdin="$(mktemp "${TMPDIR:-/tmp}/publish-guard-stdin.XXXXXX")"
  trap 'rm -f "$tmp_objects" "$tmp_stdin"' EXIT

  # Git invokes the pre-push hook with the ref-update lines
  # (`<local ref> <local sha> <remote ref> <remote sha>`) on stdin, one line
  # per ref being pushed, and this script runs from that hook without its
  # stdin redirected, so it inherits the same protocol data. Buffer it first:
  # a manual/test invocation has no such lines (immediate EOF), and that has
  # to be told apart from "one line that happens to be blank".
  cat >"$tmp_stdin" 2>/dev/null || true

  local -a ranges=()
  local saw_line=0
  local local_ref local_sha remote_ref remote_sha
  while IFS=' ' read -r local_ref local_sha remote_ref remote_sha; do
    [ -n "$local_ref" ] || continue
    saw_line=1
    if [ -z "$local_sha" ] || [ "$local_sha" = "$ZERO_SHA" ]; then
      continue # deleting a ref: nothing new is being pushed
    fi
    if [ -n "$remote_sha" ] && [ "$remote_sha" != "$ZERO_SHA" ]; then
      # The remote already has this ref: scope to exactly the commits this
      # push adds on top of what the remote already has.
      ranges+=("${remote_sha}..${local_sha}")
    else
      # A brand-new ref: there is no remote SHA to diff against. The base
      # must not fall back to "all of local history" (the bug this fixes) -
      # scope to the local default branch instead.
      local base
      if base="$(resolve_default_base "$local_sha")"; then
        ranges+=("${base}..${local_sha}")
      else
        refuse_unresolved
      fi
    fi
  done <"$tmp_stdin"

  if [ "$saw_line" -eq 0 ]; then
    # No ref-update lines were available: a manual or test invocation, not a
    # real pre-push hook run. Describe "the push" the same way - prefer the
    # configured upstream, then the local default branch - and only fall
    # back to the full local history when neither exists (a throwaway repo
    # with no remote and no main/master branch at all).
    if git rev-parse --verify --quiet '@{upstream}' >/dev/null 2>&1; then
      ranges+=("@{upstream}..HEAD")
    else
      local base
      if base="$(resolve_default_base HEAD)"; then
        ranges+=("${base}..HEAD")
      else
        ranges+=("HEAD")
      fi
    fi
  fi

  local offenders=()
  local range
  for range in "${ranges[@]}"; do
    # `rev-list --objects` lists every object reachable from the range
    # together with its path, so a guarded path committed at any point in
    # the range is named here, and the tip's own tree is covered by the
    # same listing.
    if ! git rev-list --objects "$range" >"$tmp_objects" 2>/dev/null; then
      refuse_unresolved
    fi

    local line path
    while IFS= read -r line; do
      path="${line#* }"
      [ "$path" = "$line" ] && continue
      [ -n "$path" ] || continue
      if is_guarded_path "$path"; then
        offenders+=("$path")
      fi
    done <"$tmp_objects"
  done

  if [ "${#offenders[@]}" -eq 0 ]; then
    echo "publish-guard: no scratch or daily-memory path in the commits about to be pushed (range $range)"
    exit 0
  fi

  echo "publish-guard: REFUSING the push - ${#offenders[@]} guarded path(s) in range $range:" >&2
  for path in "${offenders[@]}"; do
    echo "  $path" >&2
  done
  echo "  A PUBLIC repo must not carry local agent scratch or daily memory." >&2
  echo "  Remove these paths from the pushed history before publishing." >&2
  exit 1
}

case "$MODE" in
  staged) guard_staged ;;
  push) guard_push ;;
  *)
    echo "publish-guard: internal error - unknown mode: $MODE" >&2
    exit 5
    ;;
esac
