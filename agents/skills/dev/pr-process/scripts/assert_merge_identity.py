#!/usr/bin/env python3
"""Assert that the ACTING GitHub account is the PR's assignee.

Task b1d98dc5 (evidence: PR #1354). The assignee-only role gate in
`agents/skills/dev/pr-process/SKILL.md` checked the ROLE (the PR names you as
assignee) but never the ACCOUNT the write actually runs as. On this host the
default `gh` config is `~/.config/gh`, whose account is `quinnstoffer`, so a
write that fell back to it acted as Quinn while PR #1354 was authored and
assigned to `rowanstoffer` (merge commit `d67dcd83`, timeline
`merged actor=quinnstoffer`).

This check refuses the merge when the acting account is not the PR's
assignee, even when every role/state precondition is satisfied.

Usage:
    python3 assert_merge_identity.py <pr-number> [--repo owner/name]
                                     [--expected <login>]

Exit codes:
    0   the acting account matches the PR assignee
    3   the acting account differs from the PR assignee  -> REFUSED
    4   an identity lookup failed                        -> REFUSED (fail closed)
    64  usage error
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys

DEFAULT_REPO = "Stoffer-Industries/sindustries"


def _gh_binary() -> str:
    """Resolve the `gh` binary from PATH (tests stub it)."""
    return os.environ.get("GH_BIN") or shutil.which("gh") or "gh"


def _run_gh(args: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run(
        [_gh_binary(), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode, proc.stdout.strip(), proc.stderr.strip()


def acting_login() -> str:
    """The GitHub account the current environment actually authenticates as."""
    code, out, err = _run_gh(["api", "user", "--jq", ".login"])
    if code != 0 or not out:
        raise RuntimeError(f"could not resolve the acting GitHub account: {err or out}")
    return out.strip()


def assignee_logins(pr_number: int, repo: str) -> list[str]:
    """The logins GitHub records as the PR's assignees.

    `gh pr view --json` exposes `assignees` (a LIST); there is no singular
    `assignee` field. Asking for `assignee` makes gh fail with
    "Unknown JSON field: assignee", so the gate refused EVERY merge
    (exit 4) instead of comparing accounts - the guard was inert.
    """
    code, out, err = _run_gh(
        [
            "pr",
            "view",
            str(pr_number),
            "--repo",
            repo,
            "--json",
            "assignees",
            "--jq",
            ".assignees[].login",
        ]
    )
    if code != 0:
        raise RuntimeError(f"could not resolve the assignee of PR #{pr_number}: {err or out}")
    return [line.strip() for line in out.splitlines() if line.strip()]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pr_number", type=int, help="the PR number about to be merged")
    parser.add_argument("--repo", default=DEFAULT_REPO, help="owner/name of the repository")
    parser.add_argument(
        "--expected",
        default=None,
        help="compare the acting account against this login instead of the PR assignee",
    )
    args = parser.parse_args(argv)

    try:
        acting = acting_login()
    except RuntimeError as exc:
        print(f"pr-process identity gate: REFUSED - {exc}", file=sys.stderr)
        return 4

    expected = args.expected
    if expected is None:
        try:
            assignees = assignee_logins(args.pr_number, args.repo)
        except RuntimeError as exc:
            print(f"pr-process identity gate: REFUSED - {exc}", file=sys.stderr)
            return 4

        if not assignees:
            print(
                f"pr-process identity gate: REFUSED - PR #{args.pr_number} has no assignee, "
                "so nobody may merge it",
                file=sys.stderr,
            )
            return 4

        if acting not in assignees:
            print(
                "pr-process identity gate: REFUSED - acting account "
                f"{acting!r} is not the PR #{args.pr_number} assignee "
                f"{', '.join(repr(a) for a in assignees)}. "
                "The role precondition alone is not enough: a write that falls back to the "
                "default gh profile acts as the default account. Use the per-agent gh "
                "profile (agents/lib/gh-with-agent-token.sh) and re-run.",
                file=sys.stderr,
            )
            return 3
        expected = acting
    elif acting != expected:
        print(
            "pr-process identity gate: REFUSED - acting account "
            f"{acting!r} is not the PR #{args.pr_number} assignee {expected!r}. "
            "The role precondition alone is not enough: a write that falls back to the "
            "default gh profile acts as the default account. Use the per-agent gh "
            "profile (agents/lib/gh-with-agent-token.sh) and re-run.",
            file=sys.stderr,
        )
        return 3

    print(f"pr-process identity gate: OK - acting account {acting!r} is the assignee")
    return 0


if __name__ == "__main__":
    sys.exit(main())
