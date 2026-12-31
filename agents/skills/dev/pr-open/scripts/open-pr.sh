#!/usr/bin/env bash
# The single sanctioned entry point for opening a Sindustries PR.
#
# It refuses to open a PR unless all three hold:
#   1. the opener identity is this agent's own GitHub login, taken from this
#      agent's own gh profile                  -> assert-opener-identity.sh
#   2. the requested reviewers can reach the merge gate and are domain-relevant
#      to the changed paths                    -> assert-reviewer-capability.py
#   3. GitHub actually recorded a reviewer request after the create
#                                             -> requested_reviewers REST check
#
# Checks 1 and 2 run BEFORE the create, so a PR is never created with a bad
# opener or an unusable reviewer set. Check 3 runs after it, because only
# GitHub knows whether the request survived; if GitHub recorded no reviewer the
# PR is CLOSED again, so a PR is never left open without a reachable reviewer.
#
# Every step fails CLOSED. A check that could not run is a refusal, not a skip:
# an unresolvable changed-path set would degrade the domain axis to
# permission-only, which is the exact shape (#1335) this gate exists to stop.
#
# Usage:
#   open-pr.sh --repo <owner/name> --opener <login> --title <title> --body-file <file>
#              --reviewer <login> [--reviewer <login> ...]
#              [--assignee <login>] [--label <a,b>] [--base <branch>]
#              [--changed-paths-file <file>] [--draft]
#
# Prints the PR URL on stdout.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

repo=""
base="main"
title=""
body_file=""
labels=""
assignee=""
opener=""
changed_paths_file=""
draft="false"
declare -a reviewers=()

usage() {
  printf 'usage: %s --repo <owner/name> --opener <login> --title <title> --body-file <file> --reviewer <login> [--reviewer <login> ...] [--assignee <login>] [--label <a,b>] [--base <branch>] [--changed-paths-file <file>] [--draft]\n' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) repo="${2:-}"; shift 2 ;;
    --base) base="${2:-}"; shift 2 ;;
    --title) title="${2:-}"; shift 2 ;;
    --body-file) body_file="${2:-}"; shift 2 ;;
    --label) labels="${2:-}"; shift 2 ;;
    --assignee) assignee="${2:-}"; shift 2 ;;
    --opener) opener="${2:-}"; shift 2 ;;
    --reviewer) reviewers+=("${2:-}"); shift 2 ;;
    --changed-paths-file) changed_paths_file="${2:-}"; shift 2 ;;
    --draft) draft="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; usage >&2; exit 64 ;;
  esac
done

if [[ -z "${repo}" || -z "${opener}" || -z "${title}" || -z "${body_file}" || "${#reviewers[@]}" -eq 0 ]]; then
  usage >&2
  exit 64
fi
if [[ ! -r "${body_file}" ]]; then
  printf 'refusing PR creation: body file %s is not readable\n' "${body_file}" >&2
  exit 64
fi

# 1. Opener identity + credential source.
"${script_dir}/assert-opener-identity.sh" "${opener}"

# 2. Changed paths for the domain check.
#
# The changed-path set must resolve to a NON-EMPTY file. Both diff forms are
# tried; if both fail the resolution is refused and the failed forms are
# NAMED, because an empty set would silently degrade the domain check.
paths_file="${changed_paths_file}"
paths_source="supplied --changed-paths-file"
cleanup_paths=""
if [[ -z "${paths_file}" ]]; then
  cleanup_paths="$(mktemp)"
  paths_file="${cleanup_paths}"
  paths_source=""
  if git diff --name-only "origin/${base}...HEAD" > "${paths_file}" 2>/dev/null; then
    paths_source="git diff origin/${base}...HEAD"
  elif git diff --name-only "${base}...HEAD" > "${paths_file}" 2>/dev/null; then
    paths_source="git diff ${base}...HEAD"
  else
    printf 'refusing PR creation: could not resolve the changed paths for base %s (tried "origin/%s...HEAD" and "%s...HEAD"); the reviewer domain check would degrade to permission-only\n' \
      "${base}" "${base}" "${base}" >&2
    printf 'Run this from a git checkout with the base branch fetched, or pass --changed-paths-file.\n' >&2
    exit 1
  fi
fi
trap '[[ -n "${cleanup_paths}" ]] && rm -f "${cleanup_paths}"' EXIT

if [[ ! -s "${paths_file}" ]]; then
  printf 'refusing PR creation: the changed-path set resolved to an EMPTY file (%s); the reviewer domain check would degrade to permission-only\n' \
    "${paths_source:-${paths_file}}" >&2
  printf 'Run this from a git checkout with the base branch fetched, or pass --changed-paths-file.\n' >&2
  exit 1
fi

# 3. Reviewer capability + domain relevance, before the create.
capability_args=(--repo "${repo}" --opener "${opener}" --paths-file "${paths_file}")
for reviewer in "${reviewers[@]}"; do
  capability_args+=(--reviewer "${reviewer}")
done
python3 "${script_dir}/assert-reviewer-capability.py" "${capability_args[@]}"

# 4. Create.
create_args=(--repo "${repo}" --base "${base}" --title "${title}" --body-file "${body_file}")
if [[ -n "${labels}" ]]; then
  create_args+=(--label "${labels}")
fi
if [[ -n "${assignee}" ]]; then
  create_args+=(--assignee "${assignee}")
fi
if [[ "${draft}" == "true" ]]; then
  create_args+=(--draft)
fi
reviewer_csv="$(printf '%s,' "${reviewers[@]}")"
reviewer_csv="${reviewer_csv%,}"
create_args+=(--reviewer "${reviewer_csv}")

pr_url="$(gh pr create "${create_args[@]}")"
printf '%s\n' "${pr_url}"

# 5. Postcondition: GitHub must have recorded a reviewer request.
pr_number="${pr_url##*/}"
requested="$(gh api "repos/${repo}/pulls/${pr_number}/requested_reviewers" --jq '(.users | length) + (.teams | length)')"
if [[ "${requested}" -eq 0 ]]; then
  # The PR already exists at this point, so "refusing to leave it open" has to
  # be enforced, not just announced: close it and say what happened.
  if gh pr close "${pr_number}" --repo "${repo}" \
      --comment "Closed automatically: GitHub recorded no requested reviewer, so this PR cannot reach the merge gate. Reopen it after fixing the reviewer set." >/dev/null 2>&1; then
    printf 'refusing to leave PR %s open: GitHub recorded no requested reviewer; the PR was CLOSED\n' "${pr_number}" >&2
  else
    printf 'refusing to leave PR %s open: GitHub recorded no requested reviewer AND the PR could not be closed automatically; close PR %s by hand\n' \
      "${pr_number}" "${pr_number}" >&2
  fi
  exit 1
fi
printf 'PR %s opened with %s requested reviewer(s)\n' "${pr_number}" "${requested}"
