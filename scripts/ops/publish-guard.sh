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
#   * CREDENTIAL CONTENT. A PEM PRIVATE KEY block is a credential and is
#     refused WHEREVER it appears: the path rules above cannot see a key
#     committed under any name, in any file type - which is how a live
#     depot TLS private keypair reached this PUBLIC repo (605305c5). A
#     CERTIFICATE is public material and is deliberately not matched.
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

# ---------------------------------------------------------------------------
# Credential-shaped CONTENT (task c62e8f4e, AC3).
#
# The path rules above cannot see a credential. The 2026-12-15 publication
# commit (605305c5) carried a LIVE depot TLS private keypair into this PUBLIC
# repo; the key can be committed under ANY path, with ANY name, in ANY file
# type, and a path rule has nothing to match on. So the guard also scans the
# CONTENT that is about to be published.
#
# `-----BEGIN CERTIFICATE-----` is deliberately NOT matched: a certificate is
# public material (the depot CA is published alongside its key), and refusing
# every certificate would refuse the public half of a keypair and make the
# guard unusable. Only PRIVATE KEY blocks are credentials.
PEM_PRIVATE_KEY_RE='-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----'

# content_carries_private_key <file>
#   0  the file carries a PEM private-key block
#   1  it does not
#   2  it could not be decided (fail closed)
# Binary files are scanned too: a key does not have to be stored as text to
# be a credential.
content_carries_private_key() {
  local file="$1" rc=0
  if [ ! -f "$file" ]; then
    return 2
  fi
  grep -qE -e "$PEM_PRIVATE_KEY_RE" "$file" 2>/dev/null || rc=$?
  if [ "$rc" -eq 2 ]; then
    return 2
  fi
  if [ "$rc" -eq 0 ]; then
    return 0
  fi
  return 1
}

# staged_blob_carries_private_key <path>
#   0  the staged blob for <path> carries a PEM private-key block
#   1  it does not (including: the path is not in the index as a blob)
#   2  it could not be decided (fail closed)
# The INDEX content is scanned, not the working tree: the index is what the
# commit would carry, and `git add -f` does not change that. The index
# ENTRY is resolved first, so "there is no blob here" (rc 1) and "there is
# a blob here and I could not read it" (rc 2, fail closed) are told apart.
staged_blob_carries_private_key() {
  local path="$1" tmp rc=0 entry mode oid
  tmp="$(mktemp "${TMPDIR:-/tmp}/publish-guard-blob.XXXXXX")" || return 2

  # The INDEX ENTRY is resolved BEFORE the blob is read. Reading the blob
  # straight out of the index (`git cat-file blob ":$path"`) cannot tell
  # "there is no blob here" from "there is a blob here and I could not read
  # it" - both failures look identical, and only one of them is safe. A
  # staged PEM private key whose object cannot be READ (a partial clone, a
  # gc race, a corrupt index) is exactly the case this guard exists to stop,
  # and it used to pass the gate: every read failure was reported as
  # "clean". An unreadable blob is now a REFUSAL.
  #
  # `:(literal)` so a path containing a glob metacharacter matches exactly
  # and cannot resolve to some other path's index entry.
  entry="$(git ls-files --stage -- ":(literal)$path" 2>/dev/null)" || entry=""
  entry="${entry%%$'\n'*}"
  if [ -z "$entry" ]; then
    # Not in the index at all (a staged deletion, or a path the index does
    # not carry): there is no content that the commit would publish.
    rm -f "$tmp"
    return 1
  fi

  # The index entry is "<mode> <object> <stage>\t<path>".
  mode="${entry%% *}"
  oid="${entry#* }"
  oid="${oid%% *}"
  case "$mode" in
    160000 | 040000)
      # A gitlink (submodule) or a tree: not a blob, so no content to scan.
      rm -f "$tmp"
      return 1
      ;;
  esac

  if ! git cat-file blob "$oid" >"$tmp" 2>/dev/null; then
    # The index NAMES a blob and the blob could not be READ: undecidable.
    rm -f "$tmp"
    return 2 # unreadable-blob: fail closed
  fi

  content_carries_private_key "$tmp" || rc=$?
  rm -f "$tmp"
  return "$rc"
}

# range_blob_carries_private_key <range>
#   0  a NEW blob carried by the range carries a PEM private-key block
#      (prints "<object> <path>" for the offender on stdout)
#   1  no new blob carries one
#   2  it could not be decided (fail closed)
# Only NEW objects are scanned: `rev-list --objects A..B` lists the objects
# the range adds, so an object already published in the remote's history is
# not re-read on every push.
range_blob_carries_private_key() {
  local range="$1" tmp_objects tmp_ids rc
  tmp_objects="$(mktemp "${TMPDIR:-/tmp}/publish-guard-objects.XXXXXX")" || return 2
  tmp_ids="$(mktemp "${TMPDIR:-/tmp}/publish-guard-blobs.XXXXXX")" || return 2

  if ! git rev-list --objects "$range" >"$tmp_objects" 2>/dev/null; then
    rm -f "$tmp_objects" "$tmp_ids"
    return 2
  fi

  awk '{print $1}' "$tmp_objects" |
    git cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null |
    awk '$2 == "blob" {print $1}' >"$tmp_ids"

  if [ ! -s "$tmp_ids" ]; then
    rm -f "$tmp_objects" "$tmp_ids"
    return 1
  fi

  # One pass over every new blob decides whether to refuse; the second pass
  # only runs when something matched, and names the offender.
  if git cat-file --batch <"$tmp_ids" 2>/dev/null |
    grep -qE -e "$PEM_PRIVATE_KEY_RE"; then
    local line oid path
    while IFS=' ' read -r oid path; do
      [ -n "$oid" ] || continue
      if [ "$(git cat-file -t "$oid" 2>/dev/null || true)" != "blob" ]; then
        continue
      fi
      if git cat-file blob "$oid" 2>/dev/null | grep -qE -e "$PEM_PRIVATE_KEY_RE"; then
        printf '%s %s\n' "$oid" "$path"
        rm -f "$tmp_objects" "$tmp_ids"
        return 0
      fi
    done <"$tmp_objects"
    rm -f "$tmp_objects" "$tmp_ids"
    return 2
  fi

  rm -f "$tmp_objects" "$tmp_ids"
  return 1
}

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

  # Credential-shaped CONTENT, scanned over the same staged path set. A path
  # rule cannot see a private key: it can be committed under any path, with
  # any name, in any file type.
  local credential_offenders=()
  local rc
  while IFS= read -r -d '' path; do
    [ -n "$path" ] || continue
    if staged_blob_carries_private_key "$path"; then
      credential_offenders+=("$path")
    else
      rc=$?
      if [ "$rc" -eq 2 ]; then
        echo "publish-guard: could not read the staged content of $path - REFUSING (fail closed)" >&2
        exit 2
      fi
    fi
  done <"$tmp_paths"

  if [ "${#offenders[@]}" -eq 0 ] && [ "${#credential_offenders[@]}" -eq 0 ]; then
    echo "publish-guard: no scratch or daily-memory path is staged (${MODE} mode)"
    exit 0
  fi

  if [ "${#credential_offenders[@]}" -ne 0 ]; then
    echo "publish-guard: REFUSING - ${#credential_offenders[@]} staged file(s) carry a PEM private key:" >&2
    for path in "${credential_offenders[@]}"; do
      echo "  $path" >&2
    done
    echo "  A PEM private key is a credential. Publishing one hands it to everyone" >&2
    echo "  who can read the repo - that is how the depot TLS keypair was exposed." >&2
  fi

  if [ "${#offenders[@]}" -ne 0 ]; then
    echo "publish-guard: REFUSING - ${#offenders[@]} guarded path(s) are staged:" >&2
    for path in "${offenders[@]}"; do
      echo "  $path" >&2
    done
    echo "  These paths carry local agent scratch and daily memory into a PUBLIC repo." >&2
  fi
  echo "  The offending paths are being dropped from the index; nothing else is changed." >&2

  # Drop the offenders from the index so they cannot reach the commit. The
  # working tree is left untouched: the files stay on disk, untracked.
  local dropped=0
  for path in "${offenders[@]}" "${credential_offenders[@]}"; do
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

  echo "publish-guard: dropped ${#offenders[@]} guarded path(s) and ${#credential_offenders[@]} credential-bearing file(s) from the index" >&2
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
  local credential_offenders=()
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

    # Credential-shaped CONTENT in the same range: a new blob that carries a
    # PEM private key, under any path.
    local out="" scan_rc
    if out="$(range_blob_carries_private_key "$range")"; then
      credential_offenders+=("${out#* }")
    else
      scan_rc=$?
      if [ "$scan_rc" -eq 2 ]; then
        echo "publish-guard: could not read the pushed content in range $range - REFUSING (fail closed)" >&2
        exit 2
      fi
    fi
  done

  if [ "${#offenders[@]}" -eq 0 ] && [ "${#credential_offenders[@]}" -eq 0 ]; then
    echo "publish-guard: no scratch or daily-memory path in the commits about to be pushed (range $range)"
    exit 0
  fi

  if [ "${#credential_offenders[@]}" -ne 0 ]; then
    echo "publish-guard: REFUSING the push - ${#credential_offenders[@]} file(s) in range $range carry a PEM private key:" >&2
    for path in "${credential_offenders[@]}"; do
      echo "  $path" >&2
    done
    echo "  A PEM private key is a credential. Publishing one hands it to everyone" >&2
    echo "  who can read the repo - that is how the depot TLS keypair was exposed." >&2
  fi

  if [ "${#offenders[@]}" -ne 0 ]; then
    echo "publish-guard: REFUSING the push - ${#offenders[@]} guarded path(s) in range $range:" >&2
    for path in "${offenders[@]}"; do
      echo "  $path" >&2
    done
    echo "  A PUBLIC repo must not carry local agent scratch or daily memory." >&2
  fi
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
