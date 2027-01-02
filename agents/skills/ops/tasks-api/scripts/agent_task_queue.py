#!/usr/bin/env python3
"""Retrieve and classify an agent's active task queue.

The Tasks API and Lobster remain the source of truth for task state. This
read-only adapter makes task and GitHub state useful to heartbeat agents by
distinguishing work that can be advanced now from dependency blocks and external
waits. It never submits reviews, edits PRs, or merges; agents invoke the explicit
role-specific PR skills for every mutation.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
import importlib.util
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from typing import Any

# Bootstrap `agents.lib` so `from agents.lib import safe_run` works under plain
# `python3 <this>.py` invocations. Walks up from `__file__` looking for a
# directory containing `agents/lib/`.
import sys as _sys
from pathlib import Path as _p
_w = next(
    (a for a in [_p(__file__).resolve().parent, *_p(__file__).resolve().parents]
     if (a / "agents" / "lib").is_dir()), None)
if _w is not None and str(_w) not in _sys.path:
    _sys.path.insert(0, str(_w))
del _sys, _p, _w

from agents.lib import safe_run
from agents.lib.github_cli import (
    GITHUB_CLI_REQUEST_TIMEOUT_SECONDS,
    GhCredentials,
    gh_command,
    gh_env,
    resolve_gh_credentials,
)

CLIENT_PATH = pathlib.Path(__file__).parents[1] / "tasks_api_client.py"
SPEC = importlib.util.spec_from_file_location("tasks_api_client", CLIENT_PATH)
tasks_api_client = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(tasks_api_client)

APPROVALS_PATH = pathlib.Path(__file__).with_name("pending_tech_design_approvals.py")
APPROVALS_SPEC = importlib.util.spec_from_file_location(
    "pending_tech_design_approvals", APPROVALS_PATH
)
pending_approvals = importlib.util.module_from_spec(APPROVALS_SPEC)
assert APPROVALS_SPEC.loader is not None
APPROVALS_SPEC.loader.exec_module(pending_approvals)

IMPLEMENTATION_TYPES = {"feature", "code"}
# Single source of truth for "still in flight". Every fetch in this module must
# scope to these; an empty/absent status list means NO server-side filter and
# silently pulls terminal (done/accepted) tasks into the heartbeat queue.
ACTIVE_STATUSES = ("open", "ready", "doing", "acceptance")
DELIVERY_TAGS = ("[implementer-prs]", "[rowan-prs]")
TECH_DESIGN_TAG = "[tech-design]"
TECH_DESIGN_WAIVER_TAG = "[tech-design-not-required]"
PROGRESS_TAGS = ("[feature-task-progress-checklist]", "[code-task-progress-checklist]")
# A research task has no delivery PR, no tech-design gate and no QA gate
# (`research: []` in docs/systems/tasks.md). It closes with a
# [research-verdict] comment naming the deliverable and the ACs it answered.
# The convention exists in live data and was documented nowhere until task
# 89e43146 formalised it here.
RESEARCH_TYPE = "research"
RESEARCH_VERDICT_TAG = "[research-verdict]"
# Content tasks are owned by the content-task lobster — a different lane.
# They are NOT unowned, so they keep WAITING_EXTERNAL with a reason that
# names their owning lane (Quinn's Q1 answer on task 89e43146).
CONTENT_TYPE = "content"
# The scanned repository set is DATA, not a module constant. PR numbers are
# repo-scoped, so `workspace#83` and `sindustries#83` are different PRs; a
# single hardcoded repo made `Stoffer-Industries/workspace` structurally
# unreachable — no queue shape could carry its review requests, feedback, or
# merge candidates (task 7fba23bf). The old `REPO` constant is DELETED, not
# renamed: the source-level tripwire asserts the name is gone entirely, so a
# future edit cannot reintroduce a single-repo scanner under another name.
DEFAULT_SCANNED_REPOS = (
    "Stoffer-Industries/sindustries",
    "Stoffer-Industries/workspace",
)
REPO_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
GITHUB_IDENTITIES = {
    "rowan": ("rowanstoffer", "~/.config/gh-rowan", "ROWAN_GITHUB_TOKEN"),
    "ivy": ("ivystoffer", "~/.config/gh-ivy", "IVY_GITHUB_TOKEN"),
    "quinn": ("quinnstoffer", "~/.config/gh-quinn", "QUINN_GITHUB_TOKEN"),
    "ash": ("ashstoffer", "~/.config/gh-ash", "ASH_GITHUB_TOKEN"),
    "lox": ("loxstoffer", "~/.config/gh-lox", "LOX_GITHUB_TOKEN"),
    # Tom is the terminal human attention owner. His queue remains read-only;
    # the default gh config is used only to hydrate PR context.
    "tom": ("stoff81", "~/.config/gh", "GITHUB_TOKEN"),
}
GREEN_CHECK_CONCLUSIONS = {"success", "skipped", "neutral"}
# Tom reviews agent-authored PRs for GitHub inbox visibility only. Per
# pr-process/SKILL.md ("do not wait for Tom's PR approval") he must never gate
# merge eligibility, so he is excluded from the blocking-reviewer set unless a PR
# opts in explicitly with the tom-approval title marker.
VISIBILITY_ONLY_REVIEWERS = {"stoff81"}
CURRENT_GATE_BY_STATUS = {
    "open": "spec",
    "ready": "tech_design",
    "doing": "qa_agent",
    "acceptance": "accepted",
}
QUEUE_KIND_ORDER = {
    "authoredPrConflict": 0,
    "authoredPrFeedback": 1,
    "mergeCandidate": 2,
    "reviewRequest": 3,
    "techDesignApproval": 4,
    "task": 5,
    "workflowGate": 6,
    "attentionPage": 7,
    "authoredDraftPr": 8,
}
TASK_PRIORITY_ORDER = {"urgent": 0, "high": 1, "medium": 2, "low": 3}
# Status-stage rank used only as a tiebreak inside one priority tier.
# Without it the unified queue falls through to the title string, so an
# already in-flight task can be outranked by a brand-new task purely because
# "Implement" sorts before "Make". In-flight work ranks first; a task that
# has not started yet ranks last. Unknown statuses keep the neutral rank so
# the existing ordering is untouched.
# Spec: brain/tasks/specs/open/agent-task-queue-status-tiebreak-2026-11-24.md
# (task 9e00abf6, AC1/AC2).
TASK_STATUS_STAGE_ORDER = {"doing": 0, "acceptance": 1, "ready": 2, "open": 3}
# Per-call budget for `_gh_api`. Down from `safe_run`'s 25s default; bounded so
# a single stuck or slow GitHub response can't blow past the heartbeat slot.
# Cumulative time was the actual hang (12 URLs x 3 calls = 36 sequential ~4s
# calls = ~144s); parallelization handles cumulative wall-time, this handles
# pathological single-call latency. See
# docs/specs/agent-task-queue-cumulative-fetch-hang-2026-08-20-tech-design.md.
_GH_API_TIMEOUT_SECONDS = GITHUB_CLI_REQUEST_TIMEOUT_SECONDS
# Cap the parallel fan-out in `fetch_linked_delivery_prs`. 8 is generous for
# the current workload (12 URLs); `min(len, MAX_WORKERS)` is used at call sites.
_MAX_PARALLEL_PR_FETCH_WORKERS = 8
# Module-level flag toggled by the --verbose CLI flag. Tests reset this in
# setUp/tearDown so they don't leak verbosity across cases.
_VERBOSE = False
# Why PR hydration degraded, or None when it did not. Set by whichever branch
# trips inside `fetch_github_prs` and read once by `main()`. This has to cover
# BOTH causes — the unprovisioned precondition AND a provisioned identity whose
# `gh api` call fails — because a caller reading the JSON envelope cannot tell a
# revoked/expired token from "genuinely no open PRs" without it. Before this
# flag existed the provisioned-but-failing case propagated out loud; degrading
# it to a silent `[]` would have traded a loud crash for a blind review queue.
_PR_HYDRATION_DEGRADE_REASON: str | None = None
# Per-repository projection coverage for the current run, keyed by repo.
# A consumer that sees `reviewRequests: []` can consult this to learn WHICH
# repo failed to project instead of inferring "no PRs anywhere". A silent
# empty list must not be a reachable state (task 7fba23bf AC3).
_REPO_COVERAGE: dict[str, dict[str, Any]] = {}


class _GhApiTimeout(Exception):
    """Raised when an individual `gh api` call exceeds `_GH_API_TIMEOUT_SECONDS`.

    Callers translate this into "data unavailable" (empty reviews, no
    check_runs, skip the URL) so the script continues with partial data instead
    of aborting the heartbeat pass.
    """


class _GhApiUnavailable(_GhApiTimeout):
    """Raised when a `gh api` call could not be RUN at all.

    The child never started: the fork could not be scheduled
    (`BlockingIOError`/`OSError` errno 35 under process pressure), the
    executable is missing, or the environment could not be built. This is
    "data unavailable" of the same kind as a timeout, so it subclasses
    `_GhApiTimeout` and every existing "degrade and carry on" handler picks
    it up unchanged.

    Left unhandled it used to kill the whole queue pass: the exception
    propagated out of the PR-hydration fan-out, the run died before it
    could append its ledger completion, and the projection -- which had
    already finished -- was left in the ledger as an unmatched start, which
    the admissibility checker reads as an incomplete projection pass (task
    feb028e2).
    """


def _gh_api_failure_reason(exc: BaseException) -> str:
    """Describe a `gh api` failure in the words of what actually happened.

    `_GhApiUnavailable` ("the child never started") subclasses
    `_GhApiTimeout` ("the call exceeded its deadline"), so an
    `isinstance(exc, _GhApiTimeout)` check labels a call that never ran
    as "timed out after 60s". The behaviour was already right -- the repo
    degrades and the pass continues -- but the reason string is the
    operator-visible row in `repoCoverage.reason` and
    `prHydrationDegraded`, and "timed out" misdescribes a fork that could
    not be scheduled.

    Kept in one place so every degrade site says the same thing.
    """
    if isinstance(exc, _GhApiUnavailable):
        return "could not run"
    if isinstance(exc, _GhApiTimeout):
        return f"timed out after {_GH_API_TIMEOUT_SECONDS:.0f}s"
    returncode = getattr(exc, "returncode", None)
    return f"exit {returncode}"


def _log(msg: str, *, verbose_only: bool = False) -> None:
    """Stderr log gated by `_VERBOSE` when `verbose_only=True`. Always logs otherwise."""
    if verbose_only and not _VERBOSE:
        return
    print(f"[agent_task_queue] {msg}", file=sys.stderr, flush=True)


def _expected_login_for(config_dir: str, token_env: str) -> str:
    """Return the expected GitHub login for one configured identity."""
    for login, identity_config_dir, identity_token_env in GITHUB_IDENTITIES.values():
        if identity_token_env != token_env:
            continue
        if str(pathlib.Path(identity_config_dir).expanduser()) == str(
            pathlib.Path(config_dir).expanduser()
        ):
            return login
    return ""


def _resolve_github_credentials(
    config_dir: str,
    token_env: str,
    expected_login: str | None = None,
) -> GhCredentials:
    """Resolve and remember the shared credential for this queue run."""
    global _CREDENTIAL_RESOLUTION
    resolved = resolve_gh_credentials(
        config_dir=config_dir,
        token_env=token_env,
        expected_login=expected_login
        if expected_login is not None
        else _expected_login_for(config_dir, token_env),
    )
    _CREDENTIAL_RESOLUTION = resolved
    return resolved


# Module-level counter for `_gh_api` calls. Surfaced in the --verbose exit summary
# (AC4). Tests reset this in setUp so counts don't leak across cases.
_GH_API_CALL_COUNT = 0
# The shared credential resolver owns the process cache and its per-key lock.
# The queue keeps only the latest resolution so it can expose the actual
# credential source and reason in the JSON envelope.
_CREDENTIAL_RESOLUTION: GhCredentials | None = None
URL_RE = re.compile(r"https?://[^\s)>]+")
# PR URLs carry the repository, and PR numbers are repo-scoped: a bare number
# is ambiguous across repos. The parser keeps both halves so every fetched or
# emitted PR can name the repo it came from.
GITHUB_PR_URL_RE = re.compile(
    r"^https://github\.com/([^/]+)/([^/]+)/pull/(\d+)(?:[/?#].*)?$"
)


# The needle the checklist rule tests for: the progress comment reports the
# implementer delivery as missing. The server ships the same fact
# (`reportsMissingDelivery`), so the rule can be read from a field instead
# of the prose (task feb028e2, slice 3b).
MISSING_DELIVERY_NEEDLE = "missing `[implementer-prs]`"


def _comment_texts(task: dict[str, Any]) -> list[str]:
    """The comment texts a DETAIL-hydrated task carries.

    A projection-hydrated task carries no thread — it carries the derived
    facts instead — so this reads the thread of a detail-hydrated task and
    nothing else. Every reader goes through `_comment_facts`, which knows
    both shapes.
    """
    return [
        str(comment.get("text") or comment.get("body") or "").strip()
        for comment in task.get("comments") or []
    ]


def _comment_facts(task: dict[str, Any]) -> dict[str, Any]:
    """The comment-derived facts the classifier acts on.

    A detail-hydrated task carries the thread; a projection-hydrated task
    carries the SAME facts as fields. Both shapes must produce the same
    verdict, so every reader goes through this function and no reader reads
    prose itself. The one deliberate exception is `hasResearchVerdict`: a
    path that cannot see the comment thread reports `None` ("cannot see")
    rather than False ("not posted"), because the reason string must not
    assert an absence the path never checked (PR #1299 review).

    The projection's structured facts (task feb028e2, slices 3a and 3b) are
    ADDITIVE: a server that predates them ships neither `techDesignRef` nor
    the per-comment facts, so the legacy projection path — which rebuilds
    the texts from the older booleans — stays until the client and the
    server are deployed together.
    """
    if "comments" in task:
        return _facts_from_texts(_comment_texts(task))
    if _projection_carries_facts(task):
        return _facts_from_projection(task)
    return _facts_from_texts(
        _legacy_projection_texts(task), research_verdict_visible=False
    )


def _projection_carries_facts(projection: dict[str, Any]) -> bool:
    """Whether the projection ships the structured facts (slice 3a).

    `techDesignRef` is the marker: slice 3a added it, and it is present on
    every projection the new server produces (null when the task has no
    tech design). Its PRESENCE says the server is new enough.
    """
    return "techDesignRef" in projection


def _facts_from_projection(projection: dict[str, Any]) -> dict[str, Any]:
    """The facts a structured projection ships.

    Each one is the server's own rule, computed from the same rows, with
    the same prefixes and the same ordering, that the detail route uses.
    """
    delivery = projection.get("latestDeliveryComment")
    progress = projection.get("latestProgressComment")
    delivery = delivery if isinstance(delivery, dict) else {}
    progress = progress if isinstance(progress, dict) else {}
    urls = delivery.get("deliveryUrls")
    return {
        "hasTechDesign": bool(projection.get("hasTechDesign")),
        "hasTechDesignWaiver": bool(projection.get("hasTechDesignWaiver")),
        "hasDeliveryMarker": bool(projection.get("hasDeliveryMarker")),
        # The server does not ship this fact yet (follow-up task
        # b1316ee5-3645-4171-a10d-a4592402ec00), so the compact-projection
        # path CANNOT see whether a verdict was posted. `None` means "not
        # visible from here", which is NOT the same as "not posted": the
        # reason must never assert a false absence (PR #1299 review).
        "hasResearchVerdict": (
            bool(projection.get("hasResearchVerdict"))
            if "hasResearchVerdict" in projection
            else None
        ),
        "deliveryUrls": [str(url) for url in urls] if isinstance(urls, list) else [],
        "reportsMissingDelivery": bool(progress.get("reportsMissingDelivery")),
    }


def _facts_from_texts(
    texts: list[str], research_verdict_visible: bool = True
) -> dict[str, Any]:
    """The facts a thread of comment texts yields.

    `research_verdict_visible` is False when the texts are a RECONSTRUCTION
    from a projection that never carried the comment thread (the legacy
    projection path). There, the absence of a `[research-verdict]` marker in
    the texts says nothing about the thread, so the fact is `None`
    ("cannot see"), not False.
    """
    progress = _latest_progress_comment(texts)
    return {
        "hasTechDesign": _has_prefix(texts, (TECH_DESIGN_TAG,)),
        "hasTechDesignWaiver": _has_prefix(texts, (TECH_DESIGN_WAIVER_TAG,)),
        "hasDeliveryMarker": _has_prefix(texts, DELIVERY_TAGS),
        "hasResearchVerdict": (
            _has_prefix(texts, (RESEARCH_VERDICT_TAG,))
            if research_verdict_visible
            else None
        ),
        "deliveryUrls": _delivery_urls(texts),
        "reportsMissingDelivery": MISSING_DELIVERY_NEEDLE in progress.lower(),
    }


def _legacy_projection_texts(projection: dict[str, Any]) -> list[str]:
    """Rebuild the comment texts from a projection that predates the facts.

    The projection replaces the thread with five facts: a boolean for the
    tech design marker, one for its waiver, one for the delivery evidence,
    and the text of the latest progress and delivery comments. The marker
    booleans are the projection's ``EXISTS`` over the same prefixes
    ``_has_prefix`` reads, and the two comments are the same comments
    ``_latest_tagged_comment`` would pick from the thread.
    """
    texts: list[str] = []
    if projection.get("hasTechDesign"):
        texts.append(TECH_DESIGN_TAG)
    if projection.get("hasTechDesignWaiver"):
        texts.append(TECH_DESIGN_WAIVER_TAG)
    delivery = _projection_comment_text(projection.get("latestDeliveryComment"))
    if delivery:
        texts.append(delivery)
    elif projection.get("hasDeliveryMarker"):
        # Delivery evidence is present but the comment itself is not
        # readable, so the marker stands in for it: the evidence is there,
        # the URLs inside it are not.
        texts.append(DELIVERY_TAGS[0])
    progress = _projection_comment_text(projection.get("latestProgressComment"))
    if progress:
        texts.append(progress)
    return texts


def _projection_comment_text(comment: Any) -> str:
    """The text of one projection comment, or "" when the projection has none."""
    if not isinstance(comment, dict):
        return ""
    return str(comment.get("text") or comment.get("body") or "").strip()


def _has_prefix(texts: list[str], prefixes: tuple[str, ...]) -> bool:
    return any(text.lstrip().startswith(prefix) for text in texts for prefix in prefixes)


def _latest_tagged_comment(texts: list[str], prefixes: tuple[str, ...]) -> str:
    for text in reversed(texts):
        stripped = text.lstrip()
        if any(stripped.startswith(prefix) for prefix in prefixes):
            return text
    return ""


def _latest_progress_comment(texts: list[str]) -> str:
    return _latest_tagged_comment(texts, PROGRESS_TAGS)


def _delivery_urls(texts: list[str]) -> list[str]:
    comment = _latest_tagged_comment(texts, DELIVERY_TAGS)
    if not comment:
        return []
    urls: list[str] = []
    seen: set[str] = set()
    for match in URL_RE.finditer(comment):
        url = match.group(0).rstrip(".,)")
        if url and url not in seen:
            seen.add(url)
            urls.append(url)
    return urls


def _task_agent(task: dict[str, Any]) -> str:
    assignee = str(task.get("assignee") or "").strip()
    return assignee if assignee.lower() in GITHUB_IDENTITIES else "Rowan"


def _checks_pending(checks: list[dict[str, Any]]) -> bool:
    return any(str(check.get("status") or "").lower() != "completed" for check in checks)


def _checks_failing(checks: list[dict[str, Any]]) -> bool:
    return any(
        str(check.get("status") or "").lower() == "completed"
        and str(check.get("conclusion") or "").lower() not in GREEN_CHECK_CONCLUSIONS
        for check in checks
    )


def _parse_pr_url(url: str) -> tuple[str, int] | None:
    """Return `(owner/name, number)` for a GitHub PR URL, or None.

    The repository is parsed out of the URL rather than taken from a constant,
    so a delivery link into `Stoffer-Industries/workspace` is fetched FROM the
    workspace repo. A number-only parser silently fetched the wrong repo's
    PR — the latent half of the "two #83s collide" trap (task 7fba23bf).
    """
    match = GITHUB_PR_URL_RE.match(str(url or ""))
    if not match:
        return None
    return f"{match.group(1)}/{match.group(2)}", int(match.group(3))


def _normalize_scanned_repos(repos: list[str] | tuple[str, ...] | None) -> list[str]:
    """Validate and de-duplicate a scanned-repo list, preserving order.

    A malformed repo name is a hard error, never a silent drop: a skipped repo
    is the same false-clean shape in miniature — the queue would claim
    coverage for a repo it never asked GitHub about.
    """
    source = list(repos) if repos is not None else list(DEFAULT_SCANNED_REPOS)
    if not source:
        raise ValueError("at least one repository must be scanned")
    seen: set[str] = set()
    normalized: list[str] = []
    for raw in source:
        repo = str(raw or "").strip()
        if not REPO_NAME_RE.match(repo):
            raise ValueError(f"invalid repository {raw!r}; expected 'owner/name'")
        if repo in seen:
            continue
        seen.add(repo)
        normalized.append(repo)
    return normalized


def _record_repo_coverage(
    repo: str,
    status: str,
    *,
    open_pr_count: int | None = None,
    detail_prs_hydrated: int | None = None,
    reason: str | None = None,
) -> None:
    """Record the projection coverage of one repository for this run."""
    row = _REPO_COVERAGE.setdefault(
        repo, {"repo": repo, "status": status, "openPrCount": 0, "detailPrsHydrated": 0, "reason": None}
    )
    row["status"] = status
    if open_pr_count is not None:
        row["openPrCount"] = open_pr_count
    if detail_prs_hydrated is not None:
        row["detailPrsHydrated"] = detail_prs_hydrated
    row["reason"] = reason


def _repo_coverage_rows(scanned_repos: list[str]) -> list[dict[str, Any]]:
    """Coverage rows for every configured repo, then any extra rows."""
    rows: list[dict[str, Any]] = []
    for repo in scanned_repos:
        rows.append(
            _REPO_COVERAGE.get(
                repo,
                {
                    "repo": repo,
                    "status": "skipped",
                    "openPrCount": 0,
                    "detailPrsHydrated": 0,
                    "reason": "not-attempted",
                },
            )
        )
    for repo, row in _REPO_COVERAGE.items():
        if repo not in scanned_repos:
            rows.append(row)
    return rows


def _tech_design_approved(task: dict[str, Any]) -> bool:
    """Use the structured TaskApproval resource as the sole gate source."""
    return any(
        approval.get("type") == "tech_design" and approval.get("state") == "approved"
        for approval in (task.get("approvals") or [])
    )


def _latest_reviews(reviews: list[dict[str, Any]]) -> dict[str, str]:
    latest: dict[str, str] = {}
    for review in sorted(reviews, key=lambda item: item.get("submitted_at") or ""):
        login = str((review.get("user") or {}).get("login") or "").lower()
        state = str(review.get("state") or "").upper()
        if login and state not in {"COMMENTED", "PENDING"}:
            latest[login] = state
    return latest


def _blocking_reviewers(agent: str, pr: dict[str, Any], latest: dict[str, str]) -> list[str]:
    agent = agent.lower()
    title = str(pr.get("title") or "").lower()
    requested = {
        str(item.get("login") or "").lower()
        for item in pr.get("requested_reviewers") or []
    }
    if agent == "rowan":
        # Quinn is Rowan's blocking reviewer: WORKFLOW.md lets Rowan merge only
        # after Quinn's blocking approval and green CI. A reviewer who AUTHORED
        # the PR can never satisfy that gate -- GitHub refuses author
        # self-reviews and drops the author from `requested_reviewers` -- so a
        # Quinn-authored PR (published under quinnstoffer, implemented by
        # Rowan) could never be classified as waiting on review and its task
        # stayed ACTIONABLE forever with the reason "implementer delivery is
        # posted but no verified current external blocker remains" (task
        # 5be4d094 / workspace#104, where Stoff81 is the independent reviewer).
        # When Quinn authored the PR, the blocking reviewer is the independent
        # reviewer instead.
        author = str((pr.get("user") or {}).get("login") or "").lower()
        if author != "quinnstoffer":
            return ["quinnstoffer"]
        own_login = str(GITHUB_IDENTITIES[agent][0]).lower()
        independent = sorted(
            {
                login
                for login in (requested | set(latest))
                if login and login != "quinnstoffer" and login != own_login
            }
        )
        return independent
    if agent == "ivy":
        if "tom-approval" in title:
            return ["stoff81"]
        if "quinn-approval" in title:
            return ["quinnstoffer"]
        known = (requested | set(latest)) & {"quinnstoffer", "stoff81"}
        return sorted(known)
    own_login = GITHUB_IDENTITIES[agent][0]
    # Tom reviews agent-authored PRs for GitHub inbox visibility only. Per
    # pr-process/SKILL.md his review must never gate merge eligibility ("do not
    # wait for Tom's PR approval"), so he is excluded from the blocking set
    # unless the PR opts in explicitly via the tom-approval title marker.
    considered = requested | set(latest)
    if "tom-approval" not in title:
        considered -= VISIBILITY_ONLY_REVIEWERS
    # Prefer reviewers GitHub still lists as requested. GitHub clears
    # requested_reviewers once a review is submitted, so fall back to latest
    # review state — that keeps an approved Quinn-authored PR merge-eligible
    # without ever accepting Quinn's own review.
    still_requested = {login for login in considered if login != own_login and login in requested}
    if still_requested:
        return sorted(still_requested)
    return sorted(login for login in considered if login != own_login)


# A canonical acceptance-criteria checklist line: `- [ ] AC1: text` /
# `- [x] AC1: text`. The label is the contract; the checkbox says whether
# the delivery has closed it.
AC_CHECKBOX_LINE_RE = re.compile(
    r"^\s*-\s*\[([xX ])\]\s+(?:\*\*)?(AC\d+)(?:\*\*)?:"
)


def _ac_labels(text: str) -> dict[str, bool]:
    """Map every AC label in a checklist to whether it is ticked.

    Reads a task description or a PR body. A label that is PRESENT but
    unticked is a different state from a label that is ABSENT, and the two
    have different owners: an unticked AC still names an open step, while an
    absent AC was never carried by the delivery at all (task d668dcab).
    """
    labels: dict[str, bool] = {}
    for line in (text or "").splitlines():
        match = AC_CHECKBOX_LINE_RE.match(line)
        if match:
            labels[match.group(2)] = match.group(1).lower() == "x"
    return labels


def _classify_merged_delivery(
    pr: dict[str, Any], task_acs: dict[str, bool] | None
) -> tuple[str, str]:
    """Classify a MERGED linked delivery PR by what its body says about the ACs.

    The merged branch used to answer ACTIONABLE with the reason "waiting for
    promotion is not a verified blocker" -- a reason that names no action the
    assignee can take, so a merged, human-blocked task was re-surfaced as the
    queue's top candidate on every pass (task c62e8f4e, fix task d668dcab).
    The delivery PR's body says which state each acceptance criterion is in,
    and the three states have three different next actions:

      * present but UNTICKED -- the delivery still carries the AC as open, so
        the remaining step is the one the AC names (a human operations step,
        not code). WAITING_EXTERNAL, naming the PR and the uncovered labels.
      * ABSENT from the body -- the delivery never carried the AC, so the
        implementer still owes it. ACTIONABLE.
      * ticked -- the delivery covers every AC, so the next step is to advance
        the task; a fully covered task is NOT parked (task d668dcab AC2).
    """
    url = str(pr.get("html_url") or "")
    body_acs = _ac_labels(str(pr.get("body") or ""))
    known = task_acs or {}
    if not known:
        # This path cannot see the task's AC list (no description on the
        # payload). The body's own checklist is the only evidence available:
        # an open AC in it names a step, so it is not parked; anything else
        # keeps the historical ACTIONABLE verdict.
        unticked = sorted(label for label, ticked in body_acs.items() if not ticked)
        if unticked:
            return (
                "WAITING_EXTERNAL",
                f"linked implementation PR {url} is merged; {', '.join(unticked)} "
                "are present but unticked in its body, so the remaining step is "
                "the one the AC names, not code",
            )
        return (
            "ACTIONABLE",
            "linked implementation PR is already merged; the acceptance criteria "
            "in its body are ticked, so the next step is to advance the task",
        )
    absent = sorted(label for label in known if label not in body_acs)
    if absent:
        return (
            "ACTIONABLE",
            f"linked implementation PR {url} is merged but {', '.join(absent)} "
            "is absent from its body; add the AC with evidence in the delivery",
        )
    unticked = sorted(label for label in known if not body_acs.get(label))
    if unticked:
        return (
            "WAITING_EXTERNAL",
            f"linked implementation PR {url} is merged; {', '.join(unticked)} "
            "are present but unticked in its body, so the remaining step is the "
            "one the AC names, not code",
        )
    return (
        "ACTIONABLE",
        f"linked implementation PR {url} is merged and covers every acceptance "
        "criterion in its body; the next step is to advance the task",
    )


def _classify_delivery_pr(
    agent: str,
    pr: dict[str, Any],
    task_acs: dict[str, bool] | None = None,
) -> tuple[str, str]:
    state = str(pr.get("state") or "").lower()
    if state != "open":
        if pr.get("merged_at") or pr.get("mergedAt"):
            return _classify_merged_delivery(pr, task_acs)
        return "ACTIONABLE", "linked implementation PR is closed without merge; replacement PR required"

    if pr.get("draft"):
        return "ACTIONABLE", "linked implementation PR is still draft"

    latest = _latest_reviews(pr.get("reviews") or [])
    changes_requested_by = sorted(
        reviewer for reviewer, state in latest.items() if state == "CHANGES_REQUESTED"
    )
    if changes_requested_by:
        return "ACTIONABLE", "linked implementation PR has requested changes"

    if pr.get("mergeable") is False:
        return "ACTIONABLE", "linked implementation PR has merge conflicts"

    checks = pr.get("check_runs") or []
    if _checks_failing(checks):
        return "ACTIONABLE", "linked implementation PR has failing CI"
    if _checks_pending(checks):
        return "WAITING_EXTERNAL", "linked implementation PR is waiting on CI"

    requested = {
        str(item.get("login") or "").lower()
        for item in pr.get("requested_reviewers") or []
    }
    blocking = _blocking_reviewers(agent, pr, latest)
    approvals_present = bool(blocking) and all(latest.get(reviewer) == "APPROVED" for reviewer in blocking)
    waiting_on_review = any(reviewer in requested for reviewer in blocking)

    if approvals_present and pr.get("mergeable") is True:
        return "ACTIONABLE", "linked implementation PR is approved and ready to merge"
    if waiting_on_review:
        return "WAITING_EXTERNAL", "linked implementation PR is waiting on review"

    return (
        "ACTIONABLE",
        "implementer delivery is posted but no verified current external blocker remains",
    )


def classify_task(
    task: dict[str, Any],
    delivery_prs: dict[str, dict[str, Any]] | None = None,
) -> tuple[str, str]:
    """Return (classification, reason) for one full Tasks API task object."""
    facts = _comment_facts(task)
    active_handoffs = [
        gate for gate in task.get("workflowGates") or []
        if gate.get("state") == "outstanding" and gate.get("owner")
        # Defence in depth: a stale server-derived tech-design gate must not
        # outrank the task's own explicit waiver and mask the real blocker.
        and not (
            gate.get("gate") == "tech_design"
            and facts["hasTechDesignWaiver"]
        )
    ]
    if active_handoffs:
        agent = _task_agent(task).lower()
        owned = next(
            (gate for gate in active_handoffs if str(gate.get("owner")).lower() == agent),
            None,
        )
        if owned:
            return "ACTIONABLE", f"active workflow handoff is owned by {_task_agent(task)}"
        owners = ", ".join(str(gate["owner"]) for gate in active_handoffs)
        return "WAITING_EXTERNAL", f"active workflow handoff is owned by {owners}"

    if task.get("dependencyBlocked"):
        return "DEPENDENCY_BLOCKED", "one or more task dependencies are incomplete"
    if task.get("blocked"):
        return "BLOCKED", "task blocked flag is set"

    status = str(task.get("status") or "").lower()
    task_type = str(task.get("taskType") or "").lower()
    if status == "open" and task_type in IMPLEMENTATION_TYPES:
        # Since task 3ba96b5e split the bundled ready gate, a task can only
        # reach `ready` once its tech design (or an explicit waiver) is
        # already approved. That means "tech design missing" is an `open`
        # task condition, not a `ready` one — see the mirrored check below,
        # which is now unreachable in practice but left in place as a
        # harmless no-op in case pipeline behavior changes again.
        has_design = facts["hasTechDesign"]
        has_approval = _tech_design_approved(task)
        has_waiver = facts["hasTechDesignWaiver"]
        if not has_design and not has_waiver:
            return "ACTIONABLE", "tech design or explicit waiver is missing"
        if has_approval or has_waiver:
            return "WAITING_EXTERNAL", "tech design is ready for Lobster promotion to ready"
        return "WAITING_EXTERNAL", "tech design is waiting for approval"

    if status == "ready" and task_type in IMPLEMENTATION_TYPES:
        has_design = facts["hasTechDesign"]
        has_approval = _tech_design_approved(task)
        has_waiver = facts["hasTechDesignWaiver"]
        if not has_design and not has_waiver:
            return "ACTIONABLE", "tech design or explicit waiver is missing"
        if has_approval or has_waiver:
            return "WAITING_EXTERNAL", "delivery is ready for Lobster promotion to doing"
        return "WAITING_EXTERNAL", "tech design is waiting for approval"

    if status == "doing" and task_type in IMPLEMENTATION_TYPES:
        has_design = facts["hasTechDesign"]
        has_approval = _tech_design_approved(task)
        has_waiver = facts["hasTechDesignWaiver"]
        if not has_design and not has_waiver:
            return "ACTIONABLE", "tech design or explicit waiver is missing"
        if not has_approval and not has_waiver:
            return "WAITING_EXTERNAL", "tech design is waiting for approval"
        delivery_urls = facts["deliveryUrls"]
        # A Lobster checklist is a snapshot taken when it ran. If the implementer
        # posted `[implementer-prs]` afterwards, the checklist's "missing delivery"
        # text is stale and must not outrank the live delivery evidence — otherwise
        # a delivered task is re-surfaced as ACTIONABLE forever. Mirrors the
        # acceptance branch, which already guards its checklist check with DELIVERY_TAGS.
        if not delivery_urls and facts["reportsMissingDelivery"]:
            return "ACTIONABLE", "progress checklist says implementer delivery is missing"
        if delivery_urls:
            # The task's own AC labels. The merged-delivery verdict reads them
            # so it can tell an AC that is present-but-unticked (a human
            # operations step) from one that is absent from the delivery body
            # (an implementer step) -- task d668dcab.
            task_acs = _ac_labels(str(task.get("description") or ""))
            actionable_reasons: list[str] = []
            waiting_reasons: list[str] = []
            for url in delivery_urls:
                pr = (delivery_prs or {}).get(url)
                if pr is None:
                    actionable_reasons.append(
                        "implementer delivery is posted but live PR state is unavailable"
                    )
                    continue
                classification, reason = _classify_delivery_pr(
                    _task_agent(task), pr, task_acs
                )
                if classification == "WAITING_EXTERNAL":
                    waiting_reasons.append(reason)
                else:
                    actionable_reasons.append(reason)
            if actionable_reasons:
                return "ACTIONABLE", actionable_reasons[0]
            if waiting_reasons:
                return "WAITING_EXTERNAL", waiting_reasons[0]
        return "ACTIONABLE", "implementation PR delivery has not been posted"

    if task_type == RESEARCH_TYPE:
        # A research task is closed by a deliverable and a verdict, not by a
        # delivery PR: it carries no approval gate and no lobster workflow
        # (`research: []`). The rule therefore covers EVERY research status —
        # the type-blind `status in {"ready","doing"}` branch below would
        # otherwise call a research task ACTIONABLE with no closing action,
        # and the `acceptance` branch would ask for review/QA/post-merge
        # mechanics that do not exist for research work (task 89e43146 AC1).
        #
        # The closing path is observed, not asserted: on 2026-12-22 a live
        # research task moved `open` -> `done` in ONE PATCH, with no ladder
        # (observation task 0978d20d-d471-4c5b-9344-951f572b3c1b).
        #
        # The reason must match what the path can actually SEE. The detail
        # route reads the thread, so it can say "no verdict" or "verdict
        # posted". The compact projection ships no `hasResearchVerdict` fact
        # yet (follow-up task b1316ee5-3645-4171-a10d-a4592402ec00), so on
        # that path the fact is None: the reason covers both states rather
        # than asserting a verdict is missing when it may already be posted
        # (PR #1299 review, finding 2).
        verdict = facts["hasResearchVerdict"]
        # The close-vs-advance decision reads the task's OWN acceptance
        # criteria, not the presence of a comment (task 59cd9780 AC3). The
        # source of truth is the `- [ ]` / `- [x]` checklist in the task
        # description, read with the same `_ac_labels` helper the delivery
        # branch uses. A verdict answers the RESEARCH phase only; it does not
        # close a row that still carries open acceptance criteria.
        task_acs = _ac_labels(str(task.get("description") or ""))
        open_acs = sorted(label for label, ticked in task_acs.items() if not ticked)
        if verdict is False:
            return (
                "ACTIONABLE",
                "research task has no [research-verdict] comment: produce the deliverable "
                "named in the task description (research convention: "
                "brain/research/<slug>.md), post a [research-verdict] comment naming the "
                "deliverable and the ACs answered, then set status to done "
                "(observed path: open -> done in one PATCH, no ladder)",
            )
        if open_acs:
            labels = ", ".join(open_acs)
            if verdict is True:
                return (
                    "ACTIONABLE",
                    f"research verdict is posted but {labels} are still open: advance the "
                    "task against the remaining acceptance criteria instead of closing it "
                    "(a verdict closes the research phase only, not the remaining criteria)",
                )
            return (
                "ACTIONABLE",
                f"research task still has open acceptance criteria ({labels}): advance the "
                "task against them instead of closing it; a [research-verdict] comment, if "
                "posted, closes the research phase only, not the remaining criteria; if no "
                "verdict is posted yet, produce the deliverable first "
                "(research convention: brain/research/<slug>.md)",
            )
        if verdict is True:
            return (
                "ACTIONABLE",
                "research verdict is posted; close the task by setting status to done "
                "(observed path: open -> done in one PATCH, no ladder)",
            )
        return (
            "ACTIONABLE",
            "research task: if a [research-verdict] comment is posted, close it by setting "
            "status to done; otherwise produce the deliverable named in the task description "
            "(research convention: brain/research/<slug>.md), post a [research-verdict] "
            "comment naming the deliverable and the ACs answered, then set status to done "
            "(observed path: open -> done in one PATCH, no ladder)",
        )

    if status == "acceptance":
        if task_type in IMPLEMENTATION_TYPES and facts["hasDeliveryMarker"]:
            return "WAITING_EXTERNAL", "implementer delivery posted; verify review, QA, and post-merge state"
        if facts["reportsMissingDelivery"]:
            return "ACTIONABLE", "progress checklist says implementer delivery is missing"
        return "WAITING_EXTERNAL", "task is in acceptance; verify review, QA, and post-merge state"

    if status in {"ready", "doing"}:
        return "ACTIONABLE", f"{task_type or 'task'} task is in {status}"

    if task_type == CONTENT_TYPE:
        # Content work is owned by the content-task lobster, so it is not
        # unowned; it keeps WAITING_EXTERNAL with a reason naming its lane.
        return (
            "WAITING_EXTERNAL",
            "content task is handled by the content-task lobster; not a task-queue action",
        )

    # No action rule for this task type. Say so instead of pretending the
    # task is waiting on someone else: an unowned task type must be visibly
    # unowned (task 89e43146 AC2).
    return (
        "UNCLASSIFIED",
        f"task type '{task_type or 'none'}' has no action rule in the task queue "
        f"(task state {status})",
    )


def top_attention_owner(task: dict[str, Any]) -> str | None:
    """Return position 0: the only currently actionable attention slot."""
    owners = task.get("attentionOwners") or []
    if not isinstance(owners, list) or not owners:
        return None
    owner = owners[0]
    if not isinstance(owner, str) or not owner.strip():
        return None
    return owner.strip()


def build_queue(
    tasks: list[dict[str, Any]],
    delivery_prs: dict[str, dict[str, Any]] | None = None,
    agent: str | None = None,
) -> dict[str, Any]:
    items = []
    for task in tasks:
        top_owner = top_attention_owner(task)
        if task.get("dependencyBlocked"):
            # A real dependency gate is never satisfied by an attention-owner
            # note. An implementer must not be told this task is ACTIONABLE
            # merely because they hold position 0 — see
            # agents/skills/ops/attention-owner-routing/SKILL.md.
            classification, reason = (
                "DEPENDENCY_BLOCKED",
                "one or more task dependencies are incomplete",
            )
        elif top_owner and agent:
            if top_owner.casefold() == agent.strip().casefold():
                classification, reason = "ACTIONABLE", f"top attention owner is {top_owner}"
            else:
                classification, reason = "WAITING_EXTERNAL", f"routed to top attention owner {top_owner}"
        else:
            classification, reason = classify_task(task, delivery_prs)
        items.append(
            {
                "id": task.get("id"),
                "title": task.get("title"),
                "taskType": task.get("taskType"),
                "status": task.get("status"),
                "priority": task.get("priority"),
                "classification": classification,
                "reason": reason,
                "topAttentionOwner": top_owner,
            }
        )

    order = {
        "ACTIONABLE": 0,
        "WAITING_EXTERNAL": 1,
        "DEPENDENCY_BLOCKED": 2,
        "BLOCKED": 3,
        # UNCLASSIFIED sorts last so the relative order of the four existing
        # classifications is untouched (task 89e43146).
        "UNCLASSIFIED": 4,
    }
    items.sort(key=lambda item: (order.get(item["classification"], 99), item.get("title") or ""))
    classification_counts: dict[str, int] = {}
    for item in items:
        classification = str(item["classification"])
        classification_counts[classification] = classification_counts.get(classification, 0) + 1
    unclassified = [
        {
            "id": item.get("id"),
            "title": item.get("title"),
            "status": item.get("status"),
            "taskType": item.get("taskType"),
            "reason": item.get("reason"),
        }
        for item in items
        if item["classification"] == "UNCLASSIFIED"
    ]
    return {
        "actionableCount": sum(item["classification"] == "ACTIONABLE" for item in items),
        "classificationCounts": classification_counts,
        "unclassified": unclassified,
        "items": items,
    }


# Pass-local task-detail cache.
#
# The assignee, workflow-gate-owner, attention-owner and pending-approval
# buckets overlap, so one pass used to hydrate the same task once per bucket.
# Every detail response carries the task's full comment thread, so those
# duplicate reads are the dominant cost of a heartbeat pass: an instrumented
# pass on 2026-12-11 measured 23 detail reads for 12 unique task IDs on the
# reviewer agent, ~2.4 MB of duplicated response per pass, every pass.
#
# The cache lives for one process (one queue pass), so it can never serve
# data across passes. Within a pass each task resource is read once and
# reused. Task ``f597a4a3`` tracks the production Neon egress this causes.
_TASK_DETAIL_CACHE: dict[tuple[str, str], dict[str, Any]] = {}
_TASK_PROJECTION_OMITTED_IDS: set[str] = set()
_TASK_PROJECTION_HYDRATED_IDS: set[str] = set()


def reset_task_detail_cache() -> None:
    """Drop pass-local task details and projection omission evidence."""
    _TASK_DETAIL_CACHE.clear()
    _TASK_PROJECTION_OMITTED_IDS.clear()
    _TASK_PROJECTION_HYDRATED_IDS.clear()


def _record_task_projection_omission(task_id: str) -> None:
    """Record one task omitted because its compact projection was unreadable."""
    _TASK_PROJECTION_OMITTED_IDS.add(str(task_id))


PROJECTION_LEDGER_ENV = "TASKS_QUEUE_PROJECTION_LEDGER"
DEFAULT_PROJECTION_LEDGER = pathlib.Path.home() / ".openclaw" / "state" / "task-projection-runs.jsonl"


def _projection_ledger_path() -> pathlib.Path:
    configured = (os.getenv(PROJECTION_LEDGER_ENV) or "").strip()
    return pathlib.Path(configured).expanduser() if configured else DEFAULT_PROJECTION_LEDGER


def _in_test_context() -> bool:
    """Whether this process is a test run that must not touch the live ledger.

    The projection ledger is a shared, append-only evidence file: every lane
    writes to it and the AC1 measurement reads it. A test that writes there
    pollutes the very evidence it is meant to test, so a test run may only
    write to a ledger path it configured itself. The signals are deliberately
    narrow -- a lane that merely imports unittest is not a test run.
    """
    if os.getenv("PYTEST_CURRENT_TEST"):
        return True
    argv0 = pathlib.Path((sys.argv[0] if sys.argv else "") or ".").name
    if argv0 in {"pytest", "py.test"} or argv0.startswith("test_"):
        return True
    main_module = sys.modules.get("__main__")
    if getattr(main_module, "__package__", "") == "unittest":
        return True
    main_file = getattr(main_module, "__file__", "") or ""
    if pathlib.Path(main_file).name.startswith("test_"):
        return True
    return False


def _append_projection_ledger(event: dict[str, Any]) -> None:
    """Append one atomic, pass-local projection audit event.

    A start without a matching completion is evidence that the queue died
    mid-pass. The AC1 admissibility checker treats that hour as invalid rather
    than letting a partial, artificially cheap pass flatter the egress result.

    The append is taken under an exclusive lock on the ledger itself, so the
    repair path (``--repair``) cannot truncate a write that lands while it
    holds the lock: flock is advisory, so it only coordinates writers that
    take it too.
    """
    if not _projection_enabled():
        return
    path = _projection_ledger_path()
    if path == DEFAULT_PROJECTION_LEDGER and _in_test_context():
        raise RuntimeError(
            "refusing to write the projection ledger to the live path "
            f"{path} from a test run; point {PROJECTION_LEDGER_ENV} at a temporary file"
        )
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = (json.dumps(event, sort_keys=True, separators=(",", ":")) + "\n").encode()
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            os.write(fd, payload)
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _task_detail(base: str, task_id: str) -> dict[str, Any]:
    """Return a task detail, fetching it at most once per pass.

    Same payload shape as ``tasks_api_client.get_task``, and the same
    "never None" contract: a null payload degrades to ``{}`` so the
    downstream ``task.get(...)`` calls cannot raise ``AttributeError``.

    The ``or {}`` also keeps the memo honest. A cached ``{}`` is not None, so
    an empty task is served from the cache instead of being re-read on every
    bucket that touches it -- without the guard, a None detail would defeat
    the cache entirely.

    By default the queue hydrates from the compact workflow projection
    instead of the raw detail route; the payload shape the classifier sees is
    the same either way. A lane that genuinely needs the full comment thread
    opts out with ``TASKS_QUEUE_PROJECTION=0`` (see ``_projection_enabled``).
    """
    key = (base.rstrip("/"), str(task_id))
    detail = _TASK_DETAIL_CACHE.get(key)
    if detail is None:
        if _projection_enabled():
            detail = _projected_task(base, task_id)
        else:
            detail = tasks_api_client.get_task(task_id, base_url=base) or {}
        _TASK_DETAIL_CACHE[key] = detail
    return detail


def _projection_enabled() -> bool:
    """Whether this lane hydrates through the compact workflow projection.

    Default ON. The compact workflow projection is the queue's normal
    hydration path; the raw detail route (which loads and returns the full
    comment thread) is the exception and needs an explicit opt-out:

    * unset -> projection (the default);
    * ``TASKS_QUEUE_PROJECTION=0`` -> raw detail route (lane-level rollback);
    * ``TASKS_QUEUE_PROJECTION=1`` -> projection (still accepted).

    WHY DEFAULT ON (task 0e7a467f): the projection shipped behind an opt-in
    flag (task f597a4a3, rollout step 3) and NO real fleet lane ever set
    it -- only a disabled measurement cron did. For 14 days every heartbeat
    therefore still paid the full comment-thread cost (70,352 detail calls /
    2.16M rows on production) while the cheap path looked "available".
    Shipping a cost-saving path behind a default-off flag does not reduce
    traffic when real callers never set the flag. New rollout flags that
    gate a cost-saving path default to the cheap path, and the opt-out is
    the rollback.

    An explicit opt-out is deliberately narrow: only a lane that genuinely
    needs the full comment thread should set it, and it must say why in the
    lane definition.
    """
    return (os.getenv("TASKS_QUEUE_PROJECTION") or "").strip() != "0"


def _projected_task(base: str, task_id: str) -> dict[str, Any]:
    """Hydrate one task from the compact workflow projection.

    The projection is the detail route's strict subset with the comment
    thread replaced by the derived facts the queue reads. A task can be
    archived or deleted between the list call and hydration, and transport
    failures can affect either route identically. Any projection failure
    therefore degrades to ``{}`` instead of crashing the whole queue pass or
    retrying the same unavailable task through the detail route.
    """
    try:
        projection = tasks_api_client.get_workflow_projection(task_id, base_url=base) or {}
        if projection.get("id"):
            _TASK_PROJECTION_HYDRATED_IDS.add(str(projection["id"]))
            return projection
        _record_task_projection_omission(task_id)
        _log(f"projection hydration unavailable for task {task_id}; omitting it")
        return {}
    except Exception as error:
        _record_task_projection_omission(task_id)
        _log(
            f"projection hydration failed for task {task_id}; omitting it: "
            f"{type(error).__name__}: {error}"
        )
        return {}


# The completeness facts of every filtered read this run made (task
# 1d2143a2 AC3). The queue envelope carries them, so a reader can tell a
# complete population from a partial one instead of reading a truncated
# list as the whole board.
_READ_COMPLETENESS: list[dict[str, Any]] = []


def _record_read_completeness(read_name: str, read) -> None:
    """Record one filtered read's census (rows read / distinct / pages / ...)."""
    census = read.census()
    census["read"] = read_name
    _READ_COMPLETENESS.append(census)


def _fail_bounded_read(census_detail: str) -> None:
    """Fail the queue LOUDLY and SPECIFICALLY when a task read was PARTIAL.

    The queue is the highest-blast-radius consumer of the task read -- it is
    what every agent's heartbeat runs -- so a bounded read must not:

    * crash with a raw traceback (the client's ``TaskReadBudgetExceeded``
      is an exception, not a report);
    * print a board that reads as a complete population; or
    * exit 0 and let a caller consume a partial population as the whole
      board.

    The contract is non-zero exit PLUS the census. The census goes to stderr
    so it is visible even when stdout was never written, and the envelope
    (when there is one) carries the same facts in ``readCompleteness`` and
    ``taskReadDegraded``. See Quinn's review of 2026-12-23T23:51:05Z.
    """
    sys.stderr.write(
        "[tasks-api] ERROR: the task queue is INCOMPLETE - a filtered task "
        "read was PARTIAL and was not read to exhaustion, so this queue is "
        f"NOT a complete board: {census_detail}\n"
    )
    raise SystemExit(2)


def fetch_agent_tasks(assignee: str, base_url: str | None = None) -> list[dict[str, Any]]:
    base = base_url or tasks_api_client.get_base_url()
    read = tasks_api_client.list_tasks_with_census(
        limit=50,
        status=list(ACTIVE_STATUSES),
        assignee=assignee,
        base_url=base,
    )
    _record_read_completeness("assignee", read)
    return [_task_detail(base, task["id"]) for task in read.rows]


def fetch_workflow_gate_owner_tasks(name: str, base_url: str | None = None) -> list[dict[str, Any]]:
    """Fetch active tasks whose current outstanding gate is owned by ``name``."""
    base = base_url or tasks_api_client.get_base_url()
    read = tasks_api_client.list_tasks_with_census(
        limit=200,
        status=list(ACTIVE_STATUSES),
        workflow_gate_owner=name,
        base_url=base,
    )
    _record_read_completeness("workflowGateOwner", read)
    return [_task_detail(base, task["id"]) for task in read.rows]


def _current_outstanding_gate_for_owner(
    task: dict[str, Any], owner: str
) -> dict[str, Any] | None:
    """Return only the exact current-stage outstanding gate owned by ``owner``."""
    expected_gate = CURRENT_GATE_BY_STATUS.get(str(task.get("status") or "").lower())
    if expected_gate is None:
        return None
    owner_key = owner.strip().casefold()
    return next(
        (
            gate
            for gate in task.get("workflowGates") or []
            if str(gate.get("state") or "").lower() == "outstanding"
            and str(gate.get("gate") or "").lower() == expected_gate
            and str(gate.get("owner") or "").strip().casefold() == owner_key
        ),
        None,
    )


def _build_workflow_gate_items(
    gate_owner: str,
    tasks: list[dict[str, Any]],
    seen_ids: set[str],
) -> list[dict[str, Any]]:
    """Surface gate-owner fallback only while the attention stack is empty."""
    items: list[dict[str, Any]] = []
    for task in tasks:
        task_id = str(task.get("id") or "")
        if not task_id or task_id in seen_ids:
            continue
        # Any populated attention stack is authoritative, even when Ash appears
        # in the gate plane. Only position 0 acts until that stack is cleared.
        if task.get("attentionOwners"):
            continue
        gate = _current_outstanding_gate_for_owner(task, gate_owner)
        if gate is None:
            continue
        items.append(
            {
                "kind": "workflowGate",
                "actionable": True,
                "id": task_id,
                "title": task.get("title"),
                "taskType": task.get("taskType"),
                "status": task.get("status"),
                "priority": task.get("priority"),
                "classification": "ACTIONABLE",
                "reason": f"current {gate['gate']} gate is owned by {gate_owner}",
                "workflowGate": gate.get("gate"),
                "workflowGateOwner": gate_owner,
                "topAttentionOwner": None,
            }
        )
    return items


def fetch_attention_owner_tasks(name: str, base_url: str | None = None) -> list[dict[str, Any]]:
    """Fetch active tasks where ``name`` is a current attention owner.

    Returns the full task dict per match. The list is independent of the
    assignee query — callers must dedup against the assignee bucket before
    merging into the heartbeat queue (task ``d8fbe750``).
    """
    base = base_url or tasks_api_client.get_base_url()
    read = tasks_api_client.list_tasks_with_census(
        limit=200,
        status=list(ACTIVE_STATUSES),
        attention_owner=name,
        base_url=base,
    )
    _record_read_completeness("attentionOwner", read)
    return [_task_detail(base, task["id"]) for task in read.rows]


def _build_attention_page_items(
    attention_owner: str,
    tasks: list[dict[str, Any]],
    seen_ids: set[str],
) -> list[dict[str, Any]]:
    """Normalise attention-owner-fetched tasks into queue items.

    A task whose TOP attention owner is this lane's owner is always carried,
    even when the same agent is also the assignee. The old rule dropped every
    task already surfaced via the assignee bucket, which made an
    ``assignee == X AND attentionOwners == [X]`` task invisible in X's
    ``attentionPages`` - and therefore invisible as a top candidate for any
    lane whose only route into work is the attention-page surface.

    The task is NOT removed from the assignee bucket: it is carried in BOTH
    surfaces. ``seen_ids`` is kept for callers that track what the assignee
    bucket already holds, but it no longer suppresses a page item.
    """
    items: list[dict[str, Any]] = []
    for task in tasks:
        task_id = str(task.get("id") or "")
        top_owner = top_attention_owner(task)
        if (
            not task_id
            or not top_owner
            or top_owner.casefold() != attention_owner.strip().casefold()
        ):
            continue
        items.append(
            {
                "kind": "attentionPage",
                "actionable": True,
                "id": task_id,
                "title": task.get("title"),
                "taskType": task.get("taskType"),
                "status": task.get("status"),
                "priority": task.get("priority"),
                "classification": "ACTIONABLE",
                "reason": f"top attention owner is {top_owner}",
                "topAttentionOwner": top_owner,
            }
        )
    return items


def _gh_api(config_dir: str, token_env: str, endpoint: str) -> Any:
    """Run `gh api <endpoint>` and parse JSON. Wraps `_GH_API_TIMEOUT_SECONDS`.

    A token env var that `gh` rejects is dropped before the call, so the
    wrapper falls through to the keyring credential at `GH_CONFIG_DIR`
    instead of failing every endpoint (task 76f00654 AC1).

    Raises:
        _GhApiTimeout — when the underlying `gh api` call exceeds the per-call
            timeout. Callers handle this as "data unavailable" instead of
            propagating, so a single slow endpoint can't kill the heartbeat pass.
        subprocess.CalledProcessError — `gh api` exited non-zero with `check=True`.
    """
    global _GH_API_CALL_COUNT
    _GH_API_CALL_COUNT += 1
    credentials = _resolve_github_credentials(config_dir, token_env)
    if credentials.source == "none":
        raise subprocess.CalledProcessError(
            returncode=1,
            cmd=gh_command("api", endpoint),
            stderr=credentials.reason or "no-valid-credential",
        )
    env = gh_env(config_dir=config_dir, token=credentials.token)
    started = time.monotonic()
    try:
        result = safe_run(
            gh_command("api", endpoint),
            check=True,
            capture_output=True,
            text=True,
            env=env,
            timeout=_GH_API_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired as exc:
        elapsed = time.monotonic() - started
        if _VERBOSE:
            _log(
                f"[gh api #{_GH_API_CALL_COUNT}] timeout {elapsed:.2f}s {endpoint}",
                verbose_only=True,
            )
        raise _GhApiTimeout(
            f"gh api {endpoint} exceeded {_GH_API_TIMEOUT_SECONDS:.0f}s"
        ) from exc
    except OSError as exc:
        # The child never started: a fork that could not be scheduled
        # (errno 35 under process pressure), a missing executable, an
        # environment that could not be built. The endpoint is unavailable,
        # which is what `_GhApiTimeout` already means to every caller.
        raise _GhApiUnavailable(
            f"gh api {endpoint} could not run: {type(exc).__name__}: {exc}"
        ) from exc
    elapsed = time.monotonic() - started
    if _VERBOSE:
        _log(
            f"[gh api #{_GH_API_CALL_COUNT}] {elapsed:.2f}s {endpoint}",
            verbose_only=True,
        )
    return json.loads(result.stdout)


def _pr_repo(pr: dict[str, Any]) -> str:
    """Return the repository a hydrated PR belongs to.

    Prefers the repo stamped on by the scanner, and falls back to parsing the
    PR URL so a PR hydrated from a linked delivery URL still identifies its
    repository.
    """
    stamped = str(pr.get("repo") or "").strip()
    if stamped:
        return stamped
    parsed = _parse_pr_url(str(pr.get("html_url") or ""))
    return parsed[0] if parsed else ""


def classify_github_prs(agent: str, prs: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    """Build read-only review, conflict, feedback, and merge queues from hydrated PR data."""
    login = GITHUB_IDENTITIES[agent.lower()][0].lower()
    review_requests = []
    authored_conflicts = []
    authored_feedback = []
    merge_candidates = []
    authored_drafts = []

    for pr in prs:
        author = str((pr.get("user") or {}).get("login") or "").lower()
        requested = {
            str(item.get("login") or "").lower()
            for item in pr.get("requested_reviewers") or []
        }
        # Repo-qualified identity: PR numbers are repo-scoped, so a bare
        # number is ambiguous and two same-numbered PRs from different repos
        # would collide (or silently overwrite each other) in any
        # number-keyed collection. `id` is the collision-free composite.
        repo = _pr_repo(pr)
        number = pr.get("number")
        summary = {
            "id": f"{repo}#{number}" if repo else f"#{number}",
            "repo": repo,
            "number": number,
            "title": pr.get("title"),
            "url": pr.get("html_url"),
        }
        if login in requested and author != login:
            review_requests.append(summary)
        if author != login:
            continue

        if str(pr.get("state") or "").lower() == "open" and pr.get("mergeable") is False:
            authored_conflicts.append(
                {
                    **summary,
                    "mergeState": pr.get("mergeable_state") or pr.get("mergeStateStatus") or "dirty",
                    "reason": "authored PR has merge conflicts; rebase onto the base branch",
                    "nextAction": "rebase, preserve both sides of content conflicts, push, and re-request review",
                }
            )

        latest = _latest_reviews(pr.get("reviews") or [])
        changes_requested_by = sorted(
            reviewer for reviewer, state in latest.items() if state == "CHANGES_REQUESTED"
        )
        if changes_requested_by:
            authored_feedback.append({**summary, "changesRequestedBy": changes_requested_by})

        blocking = _blocking_reviewers(agent, pr, latest)
        checks = pr.get("check_runs") or []
        ci_green = bool(checks) and all(
            check.get("status") == "completed"
            and str(check.get("conclusion") or "").lower() in GREEN_CHECK_CONCLUSIONS
            for check in checks
        )
        approvals_present = bool(blocking) and all(
            latest.get(reviewer) == "APPROVED" for reviewer in blocking
        )
        # A draft PR is never mergeable: GitHub refuses to merge a draft, and
        # the draft flag is the author's own signal that the work is not ready
        # to land. This predicate used to ignore `draft`, so a deliberately
        # draft PR with a blocking approval and green CI was ranked as the top
        # merge candidate on every heartbeat while being impossible to merge
        # (task c2e3a106; retro pattern
        # `merge-candidate-path-ignores-draft-state`).
        merge_preconditions_met = (
            approvals_present
            and ci_green
            and pr.get("mergeable") is True
            and not changes_requested_by
        )
        if merge_preconditions_met and not pr.get("draft"):
            merge_candidates.append({**summary, "approvedBy": blocking})
        elif pr.get("draft") and str(pr.get("state") or "").lower() == "open":
            # Keep the PR visible instead of silently dropping it from the
            # queue's GitHub surface: the draft state, why it is not a merge
            # candidate, and the next action all travel with the item.
            missing = []
            if not approvals_present:
                missing.append("blocking approval")
            if not ci_green:
                missing.append("green CI")
            if pr.get("mergeable") is not True:
                missing.append("a mergeable head")
            if changes_requested_by:
                missing.append("no outstanding change requests")
            authored_drafts.append(
                {
                    **summary,
                    "isDraft": True,
                    "eligibleExceptDraft": merge_preconditions_met,
                    "reason": (
                        "authored PR is a draft; GitHub refuses to merge a draft PR"
                        + (f" (also missing: {', '.join(missing)})" if missing else "")
                    ),
                    "nextAction": (
                        "convert the PR to ready-for-review once the implementation "
                        "is complete, then merge after the blocking approval and "
                        "green CI"
                    ),
                }
            )

    return {
        "reviewRequests": review_requests,
        "authoredPrConflicts": authored_conflicts,
        "authoredPrFeedback": authored_feedback,
        "mergeCandidates": merge_candidates,
        "authoredDraftPrs": authored_drafts,
    }


def fetch_pending_tech_design_approvals(base_url: str | None = None) -> list[dict[str, Any]]:
    """Return Quinn's global approval queue, independent of task assignee.

    Scoped to ACTIVE_STATUSES on purpose. ``pending_approvals.list_tasks``
    treats an empty status list as "no filter", which let completed tasks
    reach the queue and surface as phantom approvals whenever a task's
    tech_design row was revoked (e.g. task 91864257: status=done, tech_design
    revoked, accepted approved). That single gap produced 124+ consecutive
    false-positive skips in Quinn's incident state.
    """
    base = (base_url or tasks_api_client.get_base_url()).rstrip("/")
    candidates = [
        task
        for task in pending_approvals.list_tasks(base, list(ACTIVE_STATUSES))
        if pending_approvals.needs_tech_design_review(task)
    ]
    approvals = []
    for summary in candidates:
        task = _task_detail(base, summary["id"])
        url = pending_approvals.tech_design_url(task)
        if not url or pending_approvals.tech_design_approved(task):
            continue
        approvals.append(
            {
                "id": task.get("id"),
                "title": task.get("title"),
                "status": task.get("status"),
                "assignee": task.get("assignee"),
                "techDesignUrl": url,
            }
        )
    return approvals


def _fetch_github_pr_detail(
    config_dir: str, token_env: str, repo: str, number: int, retries: int = 3
) -> dict[str, Any]:
    """Fetch PR detail from ``repo``, retrying GitHub's transient null mergeable.

    GitHub computes ``mergeable`` asynchronously and may return null while that
    calculation is in progress. A single fetch can therefore silently hide a
    PR that is otherwise ready to merge from the heartbeat queue.

    ``repo`` is an explicit argument, not a constant: the endpoint path is the
    only thing that changes, never the credential boundary.
    """
    endpoint = f"repos/{repo}/pulls/{number}"
    detail = _gh_api(config_dir, token_env, endpoint)
    for _ in range(max(0, retries - 1)):
        if detail.get("mergeable") is not None:
            break
        time.sleep(1)
        detail = _gh_api(config_dir, token_env, endpoint)
    return detail


def _fetch_check_runs(
    config_dir: str, token_env: str, repo: str, sha: str
) -> dict[str, Any]:
    """Fetch a commit's check runs from ``repo``.

    One helper for both former inline call sites: a threaded repo argument is
    exactly the shape of bug that already bit this repo twice (the
    ``/issues/`` vs ``/pulls/`` reviewer-request paths), so the repo cannot be
    threaded at one call site and forgotten at the other.
    """
    return _gh_api(
        config_dir,
        token_env,
        f"repos/{repo}/commits/{sha}/check-runs?per_page=100",
    )


def _fetch_reviews_tolerant(
    config_dir: str, token_env: str, repo: str, number: int
) -> list[dict[str, Any]]:
    """Fetch a PR's reviews, tolerating GitHub's REST->GraphQL bridge regression.

    The ``/pulls/{n}/reviews`` endpoint has intermittently returned a
    GraphQL-shaped 404 ("Could not resolve to a node") for otherwise-valid PRs
    since 2026-08-17 (see infra/runbooks/github-api-reviews-endpoint-404-regression.md).
    Other PR endpoints are unaffected. Treating the failure as "no reviews yet"
    degrades gracefully: every downstream consumer already handles an empty
    reviews list, and a PR just won't classify as a merge candidate while the
    upstream regression is active.
    """
    endpoint = f"repos/{repo}/pulls/{number}/reviews?per_page=100"
    try:
        return _gh_api(config_dir, token_env, endpoint)
    except subprocess.CalledProcessError as exc:
        stderr = (exc.stderr or "") + (exc.stdout or "")
        if "Could not resolve to a node" in stderr:
            print(
                f"[agent_task_queue] WARN: GitHub /reviews endpoint unavailable "
                f"for PR #{number}; treating as no reviews (REST->GraphQL bridge "
                f"regression). See "
                f"infra/runbooks/github-api-reviews-endpoint-404-regression.md",
                file=sys.stderr,
                flush=True,
            )
            return []
        raise


def _is_identity_provisioned(agent: str) -> bool:
    """True when the agent's declared GitHub profile dir OR token env is present.

    `GITHUB_IDENTITIES` is a static map; adding an entry is a code change that
    assumes a credential nobody may have provisioned yet (profile dir created,
    token set in ~/.openclaw/.env, account actually existing on GitHub). This
    checks the two locally-verifiable preconditions so hydration can degrade
    instead of raising a bare auth traceback.

    Either precondition alone is sufficient, so this is `or` and NOT `and`:
    some agents authenticate purely through their `~/.config/gh-<agent>` profile
    with no exported token env (ROWAN_GITHUB_TOKEN is unset in this environment;
    Rowan's provisioning comes solely from the profile dir), while others set a
    token with no profile dir. Do not tighten this to `and` — doing so marks a
    profile-only agent unprovisioned and silently returns `[]` for every
    PR-derived section, blinding the review queue behind one stderr WARN. See
    infra/runbooks/agent-github-identity-profile-unprovisioned.md.
    """
    _, config_dir, token_env = GITHUB_IDENTITIES[agent.lower()]
    profile_exists = pathlib.Path(config_dir).expanduser().is_dir()
    token_set = bool(os.environ.get(token_env))
    return profile_exists or token_set


def _hydrate_pr_work_list(
    agent: str,
    work: list[tuple[str, dict[str, Any]]],
    config_dir: str,
    token_env: str,
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Hydrate `(repo, PR)` work items in parallel; return PRs and failures.

    The fan-out is bounded by `_MAX_PARALLEL_PR_FETCH_WORKERS` so total wall
    time stays near `max(per-PR latency)` rather than `sum(...)` — the
    2026-08-20 cumulative-fetch-hang contract, now extended across repos. A
    per-PR failure degrades that PR only; the other work items still land.
    """
    if not work:
        return [], {}
    started = time.monotonic()
    workers = min(len(work), _MAX_PARALLEL_PR_FETCH_WORKERS)
    _log(
        f"fetch_github_prs: hydrating {len(work)} PR(s) across {workers} "
        f"parallel worker(s)",
        verbose_only=True,
    )

    def _hydrate_one(
        item: tuple[str, dict[str, Any]]
    ) -> tuple[str, dict[str, Any] | None, str | None]:
        repo, summary = item
        number = summary.get("number")
        try:
            detail = _fetch_github_pr_detail(config_dir, token_env, repo, number)
            detail["reviews"] = _fetch_reviews_tolerant(
                config_dir, token_env, repo, number
            )
            checks = _fetch_check_runs(
                config_dir, token_env, repo, detail["head"]["sha"]
            )
        except (_GhApiTimeout, subprocess.CalledProcessError) as exc:
            return repo, None, _gh_api_failure_reason(exc)
        detail["check_runs"] = checks.get("check_runs") or []
        detail["repo"] = repo
        return repo, detail, None

    hydrated: list[dict[str, Any]] = []
    failures: dict[str, str] = {}
    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="pr-hydrate") as pool:
        for repo, detail, failure in pool.map(_hydrate_one, work):
            if failure is not None:
                failures[repo] = failure
                _log(
                    f"gh api failure hydrating a PR from {repo!r} ({failure}); "
                    f"skipping that PR",
                    verbose_only=False,
                )
                continue
            if detail is not None:
                hydrated.append(detail)
    _log(
        f"fetch_github_prs: hydrated in {time.monotonic() - started:.2f}s",
        verbose_only=True,
    )
    return hydrated, failures


def fetch_github_prs(
    agent: str,
    repos: list[str] | tuple[str, ...] | None = None,
) -> list[dict[str, Any]]:
    """Read open PR state across every configured repo; never mutate.

    Returns `[]` (with a WARN log) instead of raising when the agent's GitHub
    identity is not provisioned or a hydration call otherwise fails on auth.
    This is enrichment layered on top of the Tasks API queue, not the queue
    itself — a missing/broken GitHub profile should degrade queue richness,
    never destroy the queue. See
    infra/runbooks/agent-github-identity-profile-unprovisioned.md.

    One repo's failure degrades only that repo: the other configured repos
    still project, and the failure is reported per repo in `repoCoverage` so
    an empty collection can never again be read as "no coverage".
    """
    global _PR_HYDRATION_DEGRADE_REASON, _REPO_COVERAGE
    scanned = _normalize_scanned_repos(repos)
    _REPO_COVERAGE = {}
    expected_login, config_dir, token_env = GITHUB_IDENTITIES[agent.lower()]
    if not _is_identity_provisioned(agent):
        _log(
            f"GitHub identity for {agent!r} is not provisioned (no profile dir, "
            f"no token env); skipping PR hydration. See "
            f"infra/runbooks/agent-github-identity-profile-unprovisioned.md",
            verbose_only=False,
        )
        _PR_HYDRATION_DEGRADE_REASON = "unprovisioned"
        for repo in scanned:
            _record_repo_coverage(repo, "skipped", reason="identity-unprovisioned")
        return []
    credentials = _resolve_github_credentials(
        config_dir, token_env, expected_login=expected_login
    )
    if credentials.source == "none":
        reason = credentials.reason or "no-valid-credential"
        _PR_HYDRATION_DEGRADE_REASON = reason
        for repo in scanned:
            _record_repo_coverage(repo, "skipped", reason=reason)
        return []
    login = expected_login.lower()
    work: list[tuple[str, dict[str, Any]]] = []
    for repo in scanned:
        try:
            prs = _gh_api(
                config_dir, token_env, f"repos/{repo}/pulls?state=open&per_page=100"
            )
        except (_GhApiTimeout, subprocess.CalledProcessError) as exc:
            # `_GhApiTimeout` is a plain Exception, NOT a CalledProcessError
            # subclass, and `_gh_api` raises it on TimeoutExpired. The two
            # classes share no attributes, so the reason is built by
            # `_gh_api_failure_reason`, which branches on the class instead of
            # reading `exc.returncode` unconditionally -- that would
            # AttributeError *inside* the handler and take the whole queue
            # down, which is the exact failure class this guard exists to
            # prevent.
            reason = _gh_api_failure_reason(exc)
            _log(
                f"gh api failure listing PRs for {repo!r} ({reason}); "
                f"degrading that repo only. See "
                f"infra/runbooks/agent-github-identity-profile-unprovisioned.md",
                verbose_only=False,
            )
            _record_repo_coverage(repo, "degraded", reason=f"gh-api-failure: {reason}")
            if _PR_HYDRATION_DEGRADE_REASON is None:
                _PR_HYDRATION_DEGRADE_REASON = f"gh-api-failure: {repo}: {reason}"
            continue
        _record_repo_coverage(repo, "ok", open_pr_count=len(prs))
        for summary in prs:
            author = str((summary.get("user") or {}).get("login") or "").lower()
            requested = {
                str(item.get("login") or "").lower()
                for item in summary.get("requested_reviewers") or []
            }
            if author != login and login not in requested:
                continue
            work.append((repo, summary))

    hydrated, failures = _hydrate_pr_work_list(agent, work, config_dir, token_env)
    hydrated_by_repo: dict[str, int] = {}
    for pr in hydrated:
        repo = _pr_repo(pr)
        hydrated_by_repo[repo] = hydrated_by_repo.get(repo, 0) + 1
    for repo in scanned:
        row = _REPO_COVERAGE.get(repo)
        if row is None:
            continue
        row["detailPrsHydrated"] = hydrated_by_repo.get(repo, 0)
        if repo in failures:
            row["status"] = "degraded"
            row["reason"] = f"pr-hydration-failure: {failures[repo]}"
    return hydrated


def fetch_linked_delivery_prs(
    agent: str,
    tasks: list[dict[str, Any]],
    github_prs: list[dict[str, Any]] | None = None,
    repos: list[str] | tuple[str, ...] | None = None,
) -> dict[str, dict[str, Any]]:
    _, config_dir, token_env = GITHUB_IDENTITIES[agent.lower()]
    prs_by_url = {
        str(pr.get("html_url")): pr for pr in (github_prs or []) if pr.get("html_url")
    }
    linked_urls = {
        url
        for task in tasks
        for url in _comment_facts(task)["deliveryUrls"]
    }

    configured = _normalize_scanned_repos(repos) if repos is not None else None

    def _hydrate_one_pr(url: str) -> tuple[str, dict[str, Any] | None]:
        """Hydrate one delivery URL's PR (detail + reviews + check-runs).

        Returns `(url, detail_or_None)`. `None` is returned (and a WARN line is
        printed) on per-URL `_GhApiTimeout` (including `_GhApiUnavailable`,
        a `gh api` call that could not be run at all) or `gh api` auth
        failure; the caller continues hydrating other URLs in the fan-out
        rather than aborting the whole call.

        The PR is fetched from the repo named by the URL, not from a constant
        and not from "the first configured repo": a delivery link into
        `Stoffer-Industries/workspace` must be hydrated from the workspace
        repo or it resolves to the wrong PR (or a 404).
        """
        parsed = _parse_pr_url(url)
        if parsed is None:
            return url, None
        repo, pr_number = parsed
        if configured is not None and repo not in configured:
            # A delivery link into an unconfigured repo is still fetched — the
            # task linked it deliberately — but it is reported as a degraded
            # coverage row so the gap is visible instead of swallowed.
            _record_repo_coverage(
                repo, "degraded", reason="linked-delivery-repo-not-configured"
            )
            _log(
                f"delivery URL {url} points at {repo!r}, which is not in the "
                f"configured repo set; fetching it anyway and reporting "
                f"degraded coverage",
                verbose_only=False,
            )
        try:
            detail = _fetch_github_pr_detail(config_dir, token_env, repo, pr_number)
            detail["reviews"] = _fetch_reviews_tolerant(
                config_dir, token_env, repo, pr_number
            )
            checks = _fetch_check_runs(
                config_dir, token_env, repo, detail["head"]["sha"]
            )
            detail["check_runs"] = checks.get("check_runs") or []
            detail["repo"] = repo
        except _GhApiUnavailable as exc:
            _log(
                f"gh api call could not run hydrating PR #{pr_number} ({url}); "
                f"skipping: {exc}",
                verbose_only=False,
            )
            return url, None
        except _GhApiTimeout as exc:
            _log(
                f"gh api timeout hydrating PR #{pr_number} ({url}); skipping: {exc}",
                verbose_only=False,
            )
            return url, None
        except subprocess.CalledProcessError as exc:
            _log(
                f"gh api auth failure hydrating PR #{pr_number} ({url}, exit "
                f"{exc.returncode}); skipping",
                verbose_only=False,
            )
            return url, None
        return url, detail

    missing_urls = sorted(
        url for url in linked_urls if url not in prs_by_url
    )
    if missing_urls:
        started = time.monotonic()
        workers = min(len(missing_urls), _MAX_PARALLEL_PR_FETCH_WORKERS)
        _log(
            f"fetch_linked_delivery_prs: hydrating {len(missing_urls)} PR(s) "
            f"with {workers} parallel worker(s)",
            verbose_only=True,
        )
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="pr-hydrate") as pool:
            for url, detail in pool.map(_hydrate_one_pr, missing_urls):
                if detail is not None and detail.get("html_url"):
                    prs_by_url[str(detail["html_url"])] = detail
        _log(
            f"fetch_linked_delivery_prs: hydrated in {time.monotonic() - started:.2f}s",
            verbose_only=True,
        )

    return prs_by_url


def build_unified_queue(
    task_items: list[dict[str, Any]],
    tech_design_approvals: list[dict[str, Any]],
    github_queue: dict[str, list[dict[str, Any]]],
    routed_task_items: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Normalize every read-only heartbeat input into one deterministic queue."""
    items: list[dict[str, Any]] = []
    for item in github_queue["authoredPrConflicts"]:
        items.append({"kind": "authoredPrConflict", "actionable": True, **item})
    for item in github_queue["authoredPrFeedback"]:
        items.append({"kind": "authoredPrFeedback", "actionable": True, **item})
    for item in github_queue["mergeCandidates"]:
        items.append({"kind": "mergeCandidate", "actionable": True, **item})
    # Authored drafts are surfaced for visibility only. A draft PR is
    # deliberately not ready to land, so it must never outrank real work and
    # never become the queue's topCandidate (task c2e3a106 AC1).
    for item in github_queue.get("authoredDraftPrs", []):
        items.append({"kind": "authoredDraftPr", "actionable": False, **item})
    for item in github_queue["reviewRequests"]:
        items.append({"kind": "reviewRequest", "actionable": True, **item})
    for item in tech_design_approvals:
        items.append(
            {
                "kind": "techDesignApproval",
                "actionable": True,
                "id": item.get("id"),
                "title": item.get("title"),
                "url": item.get("techDesignUrl"),
                "status": item.get("status"),
                "assignee": item.get("assignee"),
            }
        )
    # A task that is BOTH the assignee's and this lane's attention page is
    # carried once, as the attention page: the page is the more specific
    # routing signal and it must be able to become the lane's top candidate.
    # The task stays in the assignee bucket itself (and in actionableTaskCount)
    # - only the unified queue de-duplicates it.
    attention_page_ids = {
        str(item.get("id") or "")
        for item in (routed_task_items or [])
        if item.get("kind") == "attentionPage" and item.get("id")
    }
    for item in task_items:
        if str(item.get("id") or "") in attention_page_ids:
            continue
        items.append(
            {
                "kind": "task",
                "actionable": item.get("classification") == "ACTIONABLE",
                **item,
            }
        )
    for item in routed_task_items or []:
        items.append({**item, "actionable": True})

    def sort_key(item: dict[str, Any]) -> tuple[Any, ...]:
        actionable_rank = 0 if item.get("actionable") else 1
        kind_rank = QUEUE_KIND_ORDER.get(str(item.get("kind")), 99)
        task_priority = TASK_PRIORITY_ORDER.get(str(item.get("priority") or "").lower(), 99)
        status_stage = TASK_STATUS_STAGE_ORDER.get(str(item.get("status") or "").lower(), 99)
        return (
            actionable_rank,
            kind_rank,
            task_priority,
            status_stage,
            str(item.get("title") or ""),
            str(item.get("id") or item.get("number") or ""),
        )

    return sorted(items, key=sort_key)


def build_work_queue(
    tasks: list[dict[str, Any]],
    agent: str,
    github_prs: list[dict[str, Any]] | None = None,
    tech_design_approvals: list[dict[str, Any]] | None = None,
    delivery_prs: dict[str, dict[str, Any]] | None = None,
    attention_owner_tasks: list[dict[str, Any]] | None = None,
    attention_owner: str | None = None,
    workflow_gate_owner_tasks: list[dict[str, Any]] | None = None,
    workflow_gate_owner: str | None = None,
) -> dict[str, Any]:
    task_queue = build_queue(
        tasks,
        delivery_prs or {str(pr.get("html_url")): pr for pr in (github_prs or []) if pr.get("html_url")},
        agent,
    )
    approvals = tech_design_approvals or []
    github_queue = classify_github_prs(agent, github_prs or [])
    seen_ids = {str(item.get("id") or "") for item in task_queue["items"] if item.get("id")}
    attention_items: list[dict[str, Any]] = []
    if attention_owner and attention_owner_tasks:
        attention_items = _build_attention_page_items(
            attention_owner, attention_owner_tasks, seen_ids
        )
    routed_ids = seen_ids | {item["id"] for item in attention_items}
    workflow_gate_items: list[dict[str, Any]] = []
    if workflow_gate_owner and workflow_gate_owner_tasks:
        workflow_gate_items = _build_workflow_gate_items(
            workflow_gate_owner, workflow_gate_owner_tasks, routed_ids
        )
    queue = build_unified_queue(
        task_queue["items"],
        approvals,
        github_queue,
        [*attention_items, *workflow_gate_items],
    )
    return {
        "queue": queue,
        "topCandidate": next((item for item in queue if item["actionable"]), None),
        "tasks": task_queue["items"],
        "actionableTaskCount": task_queue["actionableCount"],
        # An unowned task type is visibly unowned: counted, listed, and
        # never actionable (task 89e43146 AC2).
        "classificationCounts": task_queue["classificationCounts"],
        "unclassifiedCount": len(task_queue["unclassified"]),
        "unclassified": task_queue["unclassified"],
        "techDesignApprovals": approvals,
        **github_queue,
        "attentionOwner": attention_owner,
        "attentionPages": attention_items,
        "workflowGateOwner": workflow_gate_owner,
        "workflowGateTasks": workflow_gate_items,
    }


def print_human(queue: dict[str, Any], assignee: str) -> None:
    print(f"{assignee} actionable tasks: {queue['actionableCount']}")
    for item in queue["items"]:
        print(
            f"{item['classification']:18} [{str(item['id'])[:8]}] "
            f"{item['status']}/{item['taskType']}: {item['title']} — {item['reason']}"
        )
    unclassified = queue.get("unclassified") or []
    if unclassified:
        print(f"{assignee} unclassified tasks: {len(unclassified)}")
        for item in unclassified:
            print(
                f"UNCLASSIFIED       [{str(item['id'])[:8]}] "
                f"{item['status']}/{item['taskType']}: {item['title']} — {item['reason']}"
            )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assignee", required=True, help="Tasks API assignee name, e.g. Rowan")
    parser.add_argument(
        "--attention-owner",
        dest="attention_owner",
        default=None,
        help="Override the attention identity (defaults to --assignee). Only tasks "
        "where that identity is attentionOwners[0] are actionable; lower slots are "
        "dormant escalation context.",
    )
    parser.add_argument(
        "--repos",
        default=None,
        help="Comma-separated owner/name list of repositories to project. "
        "Defaults to every repo in DEFAULT_SCANNED_REPOS "
        f"({', '.join(DEFAULT_SCANNED_REPOS)}). A malformed repo name is a "
        "hard error, never a silent skip.",
    )
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON")
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Emit per-stage wall-time + fan-out diagnostics on stderr. "
        "Used by AC4 instrumentation; production runs stay quiet.",
    )
    return parser


def main() -> None:
    args = build_parser().parse_args()
    projection_run_id = str(uuid.uuid4())
    projection_started_at = datetime.now(timezone.utc)
    _append_projection_ledger({
        "event": "start",
        "runId": projection_run_id,
        "agent": args.assignee,
        "startedAt": projection_started_at.isoformat().replace("+00:00", "Z"),
    })
    global _VERBOSE, _GH_API_CALL_COUNT
    _VERBOSE = args.verbose
    _GH_API_CALL_COUNT = 0
    reset_task_detail_cache()
    _READ_COMPLETENESS.clear()
    global _PR_HYDRATION_DEGRADE_REASON, _REPO_COVERAGE, _CREDENTIAL_RESOLUTION
    _PR_HYDRATION_DEGRADE_REASON = None
    _REPO_COVERAGE = {}
    _CREDENTIAL_RESOLUTION = None
    try:
        scanned_repos = _normalize_scanned_repos(
            [part for part in str(args.repos or "").split(",") if part.strip()]
            if args.repos
            else None
        )
    except ValueError as exc:
        raise SystemExit(f"invalid --repos value: {exc}")
    agent_key = args.assignee.lower()
    if agent_key not in GITHUB_IDENTITIES:
        raise SystemExit(
            f"unsupported agent {args.assignee!r}; expected Rowan, Ivy, Quinn, Ash, Lox, or Tom"
        )
    # Report identity provisioning up front on stderr. The caller-visible
    # signal is `prHydrationDegraded` below, which also covers a *provisioned*
    # identity whose `gh api` call fails — see
    # infra/runbooks/agent-github-identity-profile-unprovisioned.md.
    identity_not_provisioned = not _is_identity_provisioned(args.assignee)
    expected_login, config_dir, token_env = GITHUB_IDENTITIES[agent_key]
    if identity_not_provisioned:
        _log(
            f"GitHub identity for {args.assignee!r} is not provisioned (no "
            f"profile dir, no token env); PR-derived queue sections will be "
            f"empty. See infra/runbooks/agent-github-identity-profile-unprovisioned.md",
            verbose_only=False,
        )
        credentials = GhCredentials(
            "none", None, None, "identity-unprovisioned"
        )
    else:
        credentials = _resolve_github_credentials(
            config_dir, token_env, expected_login=expected_login
        )
    try:
        # One batch for the whole projection pass (task d141bdf5): each
        # hydrated task refreshes one projection-cache entry, and unbatched
        # each refresh re-serialises the WHOLE per-agent cache file. Batched,
        # the pass writes that file once instead of once per task.
        with tasks_api_client.cache_write_batch():
            tasks = fetch_agent_tasks(args.assignee)
    except tasks_api_client.TaskReadBudgetExceeded as exc:
        # A strict read raises rather than returning a partial population.
        # That must become a loud, specific queue failure - not a traceback.
        _fail_bounded_read(str(exc))
    # The PROJECTION pass is complete at this point: every task's compact
    # workflow projection has been hydrated and every omission recorded. The
    # ledger's completion event attests that pass, so it is written HERE --
    # before the optional GitHub enrichment below -- and not at the end of
    # main().
    #
    # It used to be written last. A pass that finished its projection and
    # then died in the enrichment phase -- a fork that could not be
    # scheduled, a revoked token, a network error -- left a COMPLETED
    # projection in the ledger as an unmatched start, and the
    # admissibility checker reads an unmatched start as "an incomplete
    # projection pass" (task feb028e2, the two poisoned hours of the
    # sanctioned window). The measurement gate was failing on a bookkeeping
    # artefact of a phase the measurement does not depend on.
    _append_projection_ledger({
        "event": "complete",
        "runId": projection_run_id,
        "agent": args.assignee,
        "startedAt": projection_started_at.isoformat().replace("+00:00", "Z"),
        "completedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "hydratedTaskCount": len(_TASK_PROJECTION_HYDRATED_IDS),
        "omissionCount": len(_TASK_PROJECTION_OMITTED_IDS),
        "omittedTaskIds": sorted(_TASK_PROJECTION_OMITTED_IDS),
    })
    approvals = fetch_pending_tech_design_approvals() if agent_key == "quinn" else []
    github_prs = fetch_github_prs(args.assignee, scanned_repos)
    delivery_prs = (
        {}
        if identity_not_provisioned
        else fetch_linked_delivery_prs(
            args.assignee, tasks, github_prs, repos=scanned_repos
        )
    )
    attention_owner = args.attention_owner or args.assignee
    try:
        attention_owner_tasks = fetch_attention_owner_tasks(attention_owner)
        workflow_gate_owner_tasks = fetch_workflow_gate_owner_tasks(args.assignee)
    except tasks_api_client.TaskReadBudgetExceeded as exc:
        _fail_bounded_read(str(exc))
    queue = build_work_queue(
        tasks,
        args.assignee,
        github_prs,
        approvals,
        delivery_prs,
        attention_owner_tasks=attention_owner_tasks,
        attention_owner=attention_owner,
        workflow_gate_owner_tasks=workflow_gate_owner_tasks,
        workflow_gate_owner=args.assignee,
    )
    # Report the degrade *reason*, not just that it happened. Both causes land
    # here: the unprovisioned precondition and a provisioned identity whose
    # `gh api` call failed (revoked token, expiry, transient network). The
    # marker is what stops a caller reading an empty PR section as "no open
    # PRs" — see infra/runbooks/agent-github-identity-profile-unprovisioned.md.
    if _PR_HYDRATION_DEGRADE_REASON is not None:
        queue["prHydrationDegraded"] = _PR_HYDRATION_DEGRADE_REASON
    # Every filtered read this run made, with its completeness facts (task
    # 1d2143a2 AC3). A reader that gets a population without this cannot
    # tell a complete read from a bounded one.
    queue["readCompleteness"] = list(_READ_COMPLETENESS)
    bounded_reads = [row for row in _READ_COMPLETENESS if row.get("bounded")]
    if bounded_reads:
        # A bounded read is PARTIAL. It is never dressed as complete: the
        # envelope says so, and stderr says so too.
        queue["taskReadDegraded"] = {
            "reason": "filtered-task-read-bounded",
            "reads": bounded_reads,
        }
        _log(
            "a filtered task read hit the client page budget; the reported "
            "population is PARTIAL",
            verbose_only=False,
        )
    queue["taskProjectionOmissionCount"] = len(_TASK_PROJECTION_OMITTED_IDS)
    if _TASK_PROJECTION_OMITTED_IDS:
        queue["taskProjectionDegraded"] = {
            "reason": "projection-hydration-omitted",
            "omittedTaskIds": sorted(_TASK_PROJECTION_OMITTED_IDS),
        }
    # Report which repositories were projected, and how each one fared. An
    # empty PR collection is only meaningful next to this: "no PRs" and "that
    # repo failed to project" are different states, and only one of them is
    # actionable for the reader (task 7fba23bf AC3).
    queue["scannedRepos"] = scanned_repos
    queue["repoCoverage"] = _repo_coverage_rows(scanned_repos)
    queue["credentialSource"] = credentials.source
    queue["credentialReason"] = credentials.reason
    if args.json:
        print(json.dumps(queue, indent=2))
    else:
        print_human(
            {
                "actionableCount": queue["actionableTaskCount"],
                "items": queue["tasks"],
                "unclassified": queue.get("unclassified") or [],
            },
            args.assignee,
        )
        print(f"Tech-design approvals: {len(queue['techDesignApprovals'])}")
        print(f"Review requests: {len(queue['reviewRequests'])}")
        for item in queue["reviewRequests"]:
            print(f"  - {item.get('id')} {item.get('title')}")
        print(f"Authored PRs with merge conflicts: {len(queue['authoredPrConflicts'])}")
        for item in queue["authoredPrConflicts"]:
            print(f"  - {item.get('id')} {item.get('title')}")
        print(f"Authored PRs with requested changes: {len(queue['authoredPrFeedback'])}")
        for item in queue["authoredPrFeedback"]:
            print(f"  - {item.get('id')} {item.get('title')}")
        print(f"Merge candidates: {len(queue['mergeCandidates'])}")
        for item in queue["mergeCandidates"]:
            print(f"  - {item.get('id')} {item.get('title')}")
        print(f"Authored draft PRs (not merge candidates): {len(queue['authoredDraftPrs'])}")
        for item in queue["authoredDraftPrs"]:
            print(f"  - {item.get('id')} {item.get('title')} — {item.get('reason')}")
        print(f"Scanned repos: {', '.join(queue.get('scannedRepos') or [])}")
        for row in queue.get("repoCoverage") or []:
            detail = f"open={row.get('openPrCount')} hydrated={row.get('detailPrsHydrated')}"
            reason = f" reason={row.get('reason')}" if row.get("reason") else ""
            print(f"  - {row.get('repo')}: {row.get('status')} ({detail}){reason}")
        if args.attention_owner:
            print(f"Attention pages for {args.attention_owner}: {len(queue['attentionPages'])}")
        print(
            f"Current workflow gates for {args.assignee}: "
            f"{len(queue['workflowGateTasks'])}"
        )
        if args.verbose:
            print(f"_gh_api call count: {_GH_API_CALL_COUNT}")
    if bounded_reads:
        # The envelope says the population is PARTIAL and carries the census,
        # but a caller that only checks the exit code would still have
        # consumed a partial board. Fail loudly and specifically: non-zero
        # exit plus the census (Quinn's review, 2026-12-23T23:51:05Z).
        _fail_bounded_read(json.dumps(bounded_reads, indent=2))


if __name__ == "__main__":
    main()
