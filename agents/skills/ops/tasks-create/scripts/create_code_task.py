#!/usr/bin/env python3
"""Create a `code` task and post its tech-design marker in ONE step.

Why this exists
---------------
A `code` task filed WITHOUT a marker comment is **dead on arrival**: the
code-task workflow lobster refuses to orchestrate it, so its `[lobster-state]`
carries the failureFingerprint

    Missing task comment `[tech-design] <url>` or `[tech-design-not-required] <reason>`.

with `lastOrchestratedAt: null` and `prUrls: []`, and the task never starts.
There is no "pick up the task" moment at which to post the marker later,
because the lobster never orchestrates the task in the first place - the
implementer cannot act on it, so the remedy has to live in the FILING path.

This script is that path's pre-flight check. It:
  1. creates the `code` task,
  2. posts the marker comment immediately (same step, not "later"),
  3. reads the task back and asserts the marker is actually on it,
  4. exits non-zero if the marker is missing - so a filer that skipped the
     marker learns about it at creation time, not six lobster passes later.

Usage
-----
    python3 agents/skills/ops/tasks-create/scripts/create_code_task.py \
        --title "..." \
        --description "..." \
        --priority high \
        --assignee Rowan \
        --tech-design-not-required "The change is confined to agent skill docs."

    # with a design instead of a waiver:
    python3 .../create_code_task.py --title "..." --description "..." \
        --tech-design-url https://github.com/<org>/<repo>/blob/<branch>/docs/specs/<slug>-tech-design.md

    # plan only, no writes:
    python3 .../create_code_task.py --title "..." --description "..." \
        --tech-design-not-required "..." --dry-run

Exactly one of `--tech-design-url` / `--tech-design-not-required` is required:
a `code` task must carry one of the two markers, and the waiver must carry a
non-empty reason (the lobster rejects an empty reason).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_BASE_URL = "https://tasks-api.sindustries.co.nz/api/v1"

MARKER_DESIGN = "[tech-design]"
MARKER_WAIVER = "[tech-design-not-required]"

# The lobster matches the marker as a TAG at the start of a comment, so the
# marker text must be the FIRST thing in the comment body.
DEAD_ON_ARRIVAL_FINGERPRINT = (
    "Missing task comment `[tech-design] <url>` or "
    "`[tech-design-not-required] <reason>`."
)


# --------------------------------------------------------------------------
# Pure helpers (unit-tested offline in test_create_code_task.py)
# --------------------------------------------------------------------------
def build_marker(tech_design_url: str | None, waiver_reason: str | None) -> str:
    """Return the marker comment text, or raise ValueError if it is unusable."""
    if tech_design_url and waiver_reason:
        raise ValueError(
            "give exactly one of --tech-design-url / --tech-design-not-required"
        )
    if tech_design_url:
        url = tech_design_url.strip()
        if not url:
            raise ValueError("--tech-design-url must not be empty")
        if not url.startswith(("http://", "https://")):
            raise ValueError(
                f"--tech-design-url must be a URL, got {url!r}"
            )
        return f"{MARKER_DESIGN} {url}"
    if waiver_reason:
        reason = waiver_reason.strip()
        if not reason:
            raise ValueError(
                "--tech-design-not-required must carry a non-empty reason "
                "(the lobster rejects an empty reason)"
            )
        return f"{MARKER_WAIVER} {reason}"
    raise ValueError(
        "a `code` task must carry a marker at creation time: pass "
        "--tech-design-url <url> or --tech-design-not-required <reason>. "
        "A code task filed without one is dead on arrival - the code-task "
        f"lobster refuses to orchestrate it ({DEAD_ON_ARRIVAL_FINGERPRINT})"
    )


def comment_is_marker(text: str | None) -> bool:
    """True when a comment body carries either marker form as its tag."""
    if not text:
        return False
    stripped = text.lstrip()
    return stripped.startswith(MARKER_DESIGN) or stripped.startswith(MARKER_WAIVER)


def task_carries_marker(task: dict) -> bool:
    """True when a task read back from the API carries a marker comment."""
    comments = task.get("comments") or []
    return any(comment_is_marker(c.get("text")) for c in comments)


# --------------------------------------------------------------------------
# Transport
# --------------------------------------------------------------------------
def _proxy_free_opener():
    # TASKS_API_BASE_URL is a first-party service call and never carries a
    # secret sentinel, so it must not travel through the egress proxy (which
    # answers with "Secret egress proxy refused the request." -> HTTP 502).
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def resolve_base_url() -> str:
    return os.environ.get("TASKS_API_BASE_URL", "").strip() or DEFAULT_BASE_URL


def resolve_token() -> str:
    """Agent-scoped credential first, generic fallback second."""
    agent = (
        os.environ.get("OPENCLAW_AGENT_ID")
        or os.environ.get("AGENT_ID")
        or ""
    ).strip().lower()
    names = []
    if agent:
        names.append(f"{agent.upper()}_TASKS_API_APPROVAL_TOKEN")
    names.append("TASKS_API_APPROVAL_TOKEN")
    for name in names:
        token = os.environ.get(name, "").strip()
        if token:
            return token
    raise SystemExit(
        "no Tasks API credential found "
        f"(looked for {', '.join(names)}); export one before filing a task"
    )


def unwrap(body):
    """Unwrap the Tasks API `data` envelope.

    The API answers every task route as ``{"data": {...}}``. A body whose
    ``data`` is null (or not an object) degrades to ``{}`` rather than
    ``None`` so a caller can call ``.get`` on the result.
    """
    if isinstance(body, dict) and "data" in body:
        data = body["data"]
        return data if isinstance(data, dict) else {}
    return body if isinstance(body, dict) else {}


def request(
    method: str,
    path: str,
    payload: dict | None = None,
    *,
    base_url: str | None = None,
    token: str | None = None,
) -> dict:
    base_url = (base_url or resolve_base_url()).rstrip("/")
    token = token or resolve_token()
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        f"{base_url}{path}",
        data=data,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
        method=method,
    )
    with _proxy_free_opener().open(req, timeout=30) as resp:
        body = resp.read().decode("utf-8")
    try:
        return unwrap(json.loads(body))
    except json.JSONDecodeError:
        return {"raw": body}


# --------------------------------------------------------------------------
# Flow
# --------------------------------------------------------------------------
def create_code_task(
    *,
    title: str,
    description: str,
    priority: str = "medium",
    assignee: str | None = None,
    tags: list[str] | None = None,
    status: str = "open",
    marker: str,
    transport=None,
) -> dict:
    """Create the task, post the marker, read the task back, verify.

    Returns a summary dict. Raises RuntimeError when the marker did not land -
    the caller must not treat a task with no marker as filed.
    """
    transport = transport or request
    payload: dict = {
        "title": title,
        "priority": priority,
        "status": status,
        "taskType": "code",
        "description": description,
    }
    if assignee:
        payload["assignee"] = assignee
    if tags:
        payload["tags"] = tags

    created = transport("POST", "/tasks", payload)
    task_id = created.get("id")
    if not task_id:
        raise RuntimeError(f"task creation returned no id: {json.dumps(created)[:400]}")

    transport("POST", f"/tasks/{task_id}/comments", {"text": marker})

    read_back = transport("GET", f"/tasks/{task_id}")
    if not task_carries_marker(read_back):
        raise RuntimeError(
            f"task {task_id} was created but the marker comment is NOT on it - "
            "it is dead on arrival "
            f"({DEAD_ON_ARRIVAL_FINGERPRINT}). Re-post the marker before "
            "handing the task on."
        )

    return {
        "id": task_id,
        "status": read_back.get("status"),
        "assignee": read_back.get("assignee"),
        "marker": marker,
        "markerVerified": True,
    }


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Create a `code` task and post its tech-design marker in one step."
    )
    p.add_argument("--title", required=True)
    p.add_argument("--description", required=True)
    p.add_argument("--priority", default="medium")
    p.add_argument("--assignee", default=None)
    p.add_argument("--tags", default=None, help="comma separated tags")
    p.add_argument("--status", default="open")
    p.add_argument("--tech-design-url", default=None)
    p.add_argument("--tech-design-not-required", default=None)
    p.add_argument(
        "--dry-run",
        action="store_true",
        help="print the marker and the plan; write nothing",
    )
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        marker = build_marker(args.tech_design_url, args.tech_design_not_required)
    except ValueError as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 2

    if args.dry_run:
        print(json.dumps({"marker": marker, "taskType": "code", "dryRun": True}, indent=2))
        return 0

    summary = create_code_task(
        title=args.title,
        description=args.description,
        priority=args.priority,
        assignee=args.assignee,
        tags=[t.strip() for t in args.tags.split(",")] if args.tags else None,
        status=args.status,
        marker=marker,
    )
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
