#!/usr/bin/env python3
"""Assert that every requested PR reviewer can reach the merge gate and is
domain-relevant to the changed paths.

Why this exists (task 36c77c05, measured on PR #1335):

    `gh pr create --reviewer ashstoffer,ivystoffer` succeeds, GitHub records the
    request, and the PR still cannot reach the merge gate.  ashstoffer holds
    `read` on the repo, so her APPROVE never counts toward
    `required_approving_review_count: 1`; and neither reviewer had any domain
    relevance to the ops/tasks-api paths that changed.  A non-empty
    `requested_reviewers` list is therefore NOT evidence that a PR is
    reviewable, and a collaborator check is not a capability check: read-only IS
    a collaborator.

Two independent axes are checked for every requested reviewer:

  capability - the LIVE repo permission of the reviewer, compared against the
               minimum for the reviewer's role.  A `blocking` reviewer needs
               `write` or better; a `visibility` reviewer needs `read`.
  relevance  - the reviewer's registered domains must cover the domain of at
               least one changed path, unless the role is `visibility`.

The changed-path set is REQUIRED, not optional.  A domain check with no paths
to check is not a check that passed, it is a check that could not run, and the
old behaviour was to skip it and accept the reviewer anyway - which is exactly
the #1335 shape (a content reviewer on an ops change) walking through the gate
that exists to stop it.  So an empty or absent changed-path set is a REFUSAL.

The request set must also contain at least one reviewer who is `blocking`,
permission-capable, domain-relevant, and is not the PR opener.  Otherwise the
merge gate can never be satisfied and the request set is refused.

Usage:
    assert-reviewer-capability.py --repo <owner/name> --reviewer <login> [--reviewer <login> ...]
                                   [--paths-file <file> | --paths <path> ...]
                                   [--opener <login>]

Exit codes: 0 = every requested reviewer passed; 1 = at least one check failed
(the message names the offending login); 64 = bad usage.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REGISTRY_PATH = SCRIPT_DIR.parent / "reviewer-routing.json"


def load_registry() -> dict:
    try:
        with REGISTRY_PATH.open(encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError) as exc:
        print(f"refusing PR: reviewer registry is unreadable: {exc}", file=sys.stderr)
        raise SystemExit(1)


def domain_for_path(path: str, registry: dict) -> str:
    """Longest-prefix domain match; unmatched paths fall back to defaultDomain."""
    best = registry.get("defaultDomain", "general")
    best_len = 0
    for name, prefixes in registry.get("domains", {}).items():
        for prefix in prefixes:
            if path.startswith(prefix) and len(prefix) > best_len:
                best, best_len = name, len(prefix)
    return best


def live_permission(repo: str, login: str) -> str:
    """Live repo permission for a login: admin|maintain|write|read|none."""
    try:
        result = subprocess.run(
            ["gh", "api", f"repos/{repo}/collaborators/{login}/permission", "--jq", ".permission"],
            capture_output=True,
            text=True,
            check=False,
        )
    except FileNotFoundError:
        return "none"
    if result.returncode != 0:
        return "none"
    return (result.stdout or "").strip() or "none"


def permission_rank(registry: dict, permission: str) -> int:
    return int(registry.get("permissionRank", {}).get(permission, 0))


def main() -> int:
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--repo", required=True, help="owner/name of the repository the PR targets")
    parser.add_argument("--reviewer", action="append", default=[], help="requested reviewer login (repeatable)")
    parser.add_argument("--paths-file", help="file with one changed path per line")
    parser.add_argument("--paths", nargs="*", default=[], help="changed paths")
    parser.add_argument("--opener", help="the login that will open the PR")
    args = parser.parse_args()

    if not args.reviewer:
        print("refusing PR: no reviewer was requested", file=sys.stderr)
        return 64

    paths = list(args.paths)
    paths_file_lines = 0
    if args.paths_file:
        try:
            with open(args.paths_file, encoding="utf-8") as handle:
                for line in handle:
                    stripped = line.strip()
                    if stripped:
                        paths_file_lines += 1
                        paths.append(stripped)
        except OSError as exc:
            print(f"refusing PR: changed-paths file is unreadable: {exc}", file=sys.stderr)
            return 64

    # Fail closed: an empty changed-path set means the domain axis cannot be
    # evaluated at all, so no reviewer can be shown to be domain-relevant.
    if not paths:
        if args.paths_file:
            reason = (
                f"the changed-paths file {args.paths_file} contains no changed path "
                f"({paths_file_lines} non-empty line(s))"
            )
        else:
            reason = "no changed paths were supplied (--paths / --paths-file)"
        print(
            f"refusing PR: {reason}, so domain relevance cannot be verified; "
            f"a blocking reviewer with no domain relevance would be accepted, "
            f"which is the #1335 shape this gate exists to stop",
            file=sys.stderr,
        )
        return 1

    registry = load_registry()
    roles = registry.get("roles", {})
    rank = registry.get("permissionRank", {})
    changed_domains = sorted({domain_for_path(path, registry) for path in paths})

    failures: list[str] = []
    capable_blocking: list[str] = []
    notes: list[str] = []

    for login in args.reviewer:
        spec = registry.get("reviewers", {}).get(login)
        if spec is None:
            failures.append(
                f"reviewer {login} is not a registered reviewer; add it to "
                f"{REGISTRY_PATH.name} with a role and its domains before requesting it"
            )
            continue

        role = spec.get("role", "")
        role_spec = roles.get(role, {})
        min_permission = role_spec.get("minPermission", "none")
        domain_required = bool(role_spec.get("domainRequired", False))
        reviewer_domains = spec.get("domains", [])

        if args.opener and login.lower() == args.opener.lower():
            failures.append(
                f"reviewer {login} is the PR opener; GitHub will not accept a self-review request "
                f"and the request would never reach a reviewer queue"
            )
            continue

        permission = live_permission(args.repo, login)
        if permission_rank(registry, permission) < permission_rank(registry, min_permission):
            failures.append(
                f"reviewer {login} holds only '{permission}' repo permission; a '{role}' reviewer "
                f"needs '{min_permission}' or better"
            )
            continue

        if domain_required:
            if not any(domain in reviewer_domains for domain in changed_domains):
                failures.append(
                    f"reviewer {login} has no domain relevance to the changed paths "
                    f"(reviewer domains: {','.join(reviewer_domains) or 'none'}; "
                    f"changed-path domains: {','.join(changed_domains)})"
                )
                continue

        notes.append(
            f"reviewer {login}: role={role} permission={permission} domains={','.join(reviewer_domains) or 'none'}"
        )
        if role == "blocking":
            capable_blocking.append(login)

    if not capable_blocking:
        failures.append(
            "no permission-capable, domain-relevant blocking reviewer was requested; "
            "the merge gate (required_approving_review_count) can never be satisfied"
        )

    if failures:
        for failure in failures:
            print(f"refusing PR: {failure}", file=sys.stderr)
        return 1

    for note in notes:
        print(note)
    print(f"reviewer capability verified for {args.repo}: {', '.join(args.reviewer)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
