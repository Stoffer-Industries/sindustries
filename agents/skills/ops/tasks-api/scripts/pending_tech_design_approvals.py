#!/usr/bin/env python3
"""List feature and code tasks that have a [tech-design] document link but
no approved structured ``tech_design`` TaskApproval row.

The design link remains a durable task comment. Approval state does not:
comments are audit/context only, while ``task.approvals`` is the sole gate
source shared by this queue and the feature-task Lobster.

Usage:
  python3 agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py

  TASKS_API_BASE_URL is required and is read from the environment. It is the live
  route, owned by `~/.openclaw/.env`; the prodlike origin is a local-dev fallback
  only, so a caller running inside the OpenClaw runtime follows the live route.

  Scopes to ACTIVE_STATUSES by default. Pass --status one or more times to
  override (including a terminal status, for deliberate forensics).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib
import sys
import urllib.error
import urllib.parse
import urllib.request

# Bootstrap `agents.lib` so `from agents.lib.tasks_api_auth import ...` works
# under plain `python3 <this>.py` invocations, mirroring the pattern used by
# agents/workflows/feature-task/run.py.
import sys as _sys
from pathlib import Path as _p
_w = next(
    (a for a in [_p(__file__).resolve().parent, *_p(__file__).resolve().parents]
     if (a / "agents" / "lib").is_dir()), None)
if _w is not None and str(_w) not in _sys.path:
    _sys.path.insert(0, str(_w))
del _sys, _p, _w

from agents.lib.tasks_api_auth import auth_headers

# The shared client owns the conditional-read mechanism (task a610bbf9). This
# script imports it rather than growing a second ETag implementation; the
# transport is shared, the credential is still this script's own.
_CLIENT_PATH = pathlib.Path(__file__).resolve().parents[1] / "tasks_api_client.py"
_client_spec = importlib.util.spec_from_file_location("tasks_api_client", _CLIENT_PATH)
tasks_api_client = importlib.util.module_from_spec(_client_spec)
assert _client_spec.loader is not None
_client_spec.loader.exec_module(tasks_api_client)

DEFAULT_BASE_URL_ENV = "TASKS_API_BASE_URL"
DEFAULT_PAGE_SIZE = 100
# Single source of truth for "still in flight". An empty status list means NO
# filter in list_tasks(), so terminal (done/accepted) tasks leak into the queue
# whenever a tech_design row was revoked. Keep this aligned with
# agent_task_queue.ACTIVE_STATUSES.
ACTIVE_STATUSES = ("open", "ready", "doing", "acceptance")


def api_request(method: str, base_url: str, path: str, payload=None) -> dict:
    url = f"{base_url.rstrip('/')}{path}"
    data = None
    # The Tasks API is Clerk-gated: every endpoint answers an unauthenticated
    # request with 401 AUTH_REQUIRED. This script carried its own urllib copy
    # that fixed the proxy problem but never sent the credential, so the
    # pending-tech-design queue returned 401 instead of a task list.
    headers = auth_headers()
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    # TASKS_API_BASE_URL points at the local Tasks API.  The default urllib
    # opener honours ambient HTTP(S)_PROXY values, which routes this local
    # call through the secret-egress proxy and produces a misleading 502.
    # Match tasks_api_client.py and bypass the proxy explicitly.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=30) as resp:
        body = resp.read().decode("utf-8")
        return json.loads(body) if body else {}


def get_base_url() -> str:
    base = (os.getenv(DEFAULT_BASE_URL_ENV) or "").strip()
    if not base:
        raise SystemExit(f"{DEFAULT_BASE_URL_ENV} is required")
    return base


def needs_tech_design_review(task: dict) -> bool:
    """Feature and code tasks both go through a [tech-design]/[tech-design-approved]
    gate (see agents/workflows/feature-task/src/main.rs ready_checks and
    code_task_ready_checks). Code tasks were previously excluded here, which let
    approved-but-unreviewed code-task designs sit unapproved indefinitely."""
    if task.get("taskType") in ("feature", "code"):
        return True
    tags = task.get("tags") or []
    return any(t == "feature-factory" for t in tags)


def tagged_values(comments: list[dict], tag: str) -> list[str]:
    """Mirror agents/workflows/feature-task/src/main.rs tagged_values.

    Comment text is trimmed; if it STARTS WITH `tag`, the rest (trimmed) is
    returned. Substring matches that are not at the start are ignored — this
    is what skips the lobster's `Missing task comment [tech-design-approved]`
    checklist complaints.
    """
    out: list[str] = []
    for comment in comments:
        text = (comment.get("text") or "").strip()
        if not text:
            continue
        if text.startswith(tag):
            out.append(text[len(tag):].strip())
    return out


def tech_design_url(task: dict) -> str | None:
    """The tech-design document the task points at.

    The compact projection ships the first HTTP(S) URL from the tagged value
    as `techDesignRef`, so a projection-hydrated task is read from that field
    without receiving the surrounding comment prose. Legacy detail payloads
    still use the first non-empty tagged value for backward compatibility.

    A task that carries neither the fact nor a thread yields None; the
    reader falls back to the detail route in that case, so a missing field
    alone never turns into an empty queue.
    """
    if "techDesignRef" in task:
        value = task.get("techDesignRef")
        return str(value) if value else None
    for value in tagged_values(task.get("comments") or [], "[tech-design]"):
        if value:
            return value
    return None


def tech_design_approved(task: dict) -> bool:
    """Return true only for an approved structured tech-design row."""
    return any(
        approval.get("type") == "tech_design" and approval.get("state") == "approved"
        for approval in (task.get("approvals") or [])
    )


def read_tasks(base_url: str, statuses: list[str]):
    """Read the whole in-flight population and report what was read.

    The list endpoint returns `{ data: [...], page: { nextCursor, hasNextPage } }`.
    `includeArchived=false` excludes archived tasks. Multi-status filtering
    isn't supported server-side, so it is filtered client-side.

    The read goes through the client's shared paginator, which follows the
    cursor to exhaustion and de-duplicates by task id at the paginator
    boundary. The result carries rows read / distinct tasks / pages /
    exhausted, so the census below can be reconciled by the next reader.
    """
    def fetch(query: dict) -> dict:
        path = tasks_api_client.normalized_list_path(query)
        _status, response, _from_cache = tasks_api_client.conditional_get_json(
            base_url, path, auth_headers()
        )
        return response or {}

    return tasks_api_client.list_tasks_complete(
        base_url,
        limit=DEFAULT_PAGE_SIZE,
        include_archived=False,
        statuses=statuses or None,
        fetch_page=fetch,
    )


def list_tasks(base_url: str, statuses: list[str]) -> list[dict]:
    """Backwards-compatible list view over the completeness-aware read."""
    return read_tasks(base_url, statuses).rows


def fetch_task_detail(base_url: str, task_id: str) -> dict:
    """Hydrate comments (design link) and structured approvals per task."""
    response = api_request("GET", base_url, f"/tasks/{task_id}")
    return response.get("data") or {}


def fetch_workflow_projection(base_url: str, task_id: str) -> dict:
    """Fetch the compact workflow projection for one task.

    The projection carries the tech-design URL (`techDesignRef`) and the
    structured approvals, so it replaces the detail route's thread: one
    small payload instead of every comment on the task.

    This script's own `api_request` is used rather than the shared
    client's, so the credential path stays the one this script already
    authenticates with.
    """
    response = api_request("GET", base_url, f"/tasks/{task_id}/workflow-projection")
    return response.get("data") or {}


def fetch_task_for_approvals(base_url: str, task_id: str) -> dict:
    """Hydrate one task for the pending-approvals reader.

    The compact projection replaces the detail route's thread. A server that
    predates the fact does not ship the KEY, so the reader falls back to the
    detail route rather than reporting an EMPTY queue (task feb028e2,
    slice 3b). "Does not ship it" is the KEY, not the value: a server that
    knows the fact always ships `techDesignRef`, and a task with no design
    ships it as null — that is the ANSWER, not a fallback case, and this
    reader must not re-derive it from the thread. The projection is a strict
    subset of the detail payload, so the fallback changes nothing but the
    bytes on the wire.
    """
    try:
        projection = fetch_workflow_projection(base_url, task_id)
    except Exception as error:  # noqa: BLE001
        print(
            f"projection read failed for task {task_id}: "
            f"{type(error).__name__}: {error}",
            file=sys.stderr,
        )
        projection = {}
    if "techDesignRef" in projection:
        return projection
    return fetch_task_detail(base_url, task_id)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--status",
        action="append",
        default=None,
        help="Filter to tasks with this status. May be passed multiple times. "
        "Default: the in-flight statuses (open, ready, doing, acceptance).",
    )
    parser.add_argument(
        "--base-url",
        default=None,
        help=f"Override ${DEFAULT_BASE_URL_ENV}.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit machine-readable JSON instead of a human summary.",
    )
    args = parser.parse_args()

    base = (args.base_url or get_base_url()).rstrip("/")
    statuses = args.status or list(ACTIVE_STATUSES)

    read = read_tasks(base, statuses)
    candidates = [t for t in read.rows if needs_tech_design_review(t)]
    tasks = [fetch_task_for_approvals(base, t["id"]) for t in candidates]
    pending = []
    for task in tasks:
        url = tech_design_url(task)
        if not url:
            continue
        if tech_design_approved(task):
            continue
        pending.append(
            {
                "id": task.get("id"),
                "title": task.get("title"),
                "status": task.get("status"),
                "assignee": task.get("assignee"),
                "techDesignUrl": url,
            }
        )

    census = read.census()
    census["candidates"] = len(candidates)

    if args.json:
        json.dump(
            {
                "pendingApprovals": pending,
                "count": len(pending),
                "census": census,
            },
            sys.stdout,
            indent=2,
        )
        sys.stdout.write("\n")
        return 0

    census_line = (
        f"checked {len(tasks)} task(s) — rows read {read.rows_read} / "
        f"population tasks {read.population_tasks} / "
        f"distinct tasks returned {read.returned_tasks} / "
        f"pages {read.pages_read} / "
        f"exhausted {str(read.exhausted).lower()} / bounded {str(read.bounded).lower()}"
        f" (server filter: {read.filter})"
    )
    if read.status_filter:
        census_line += (
            f" (status filter applied {read.status_filter_applied}-side: "
            f"{read.status_filter})"
        )

    if not pending:
        print(f"No feature/code tasks pending tech-design approval ({len(tasks)} checked).")
        print(census_line)
        return 0

    print(f"{len(pending)} feature/code task(s) pending tech-design approval:")
    print(census_line)
    for item in pending:
        print(f"  - [{item['status']:11s}] {item['id'][:8]}  {item['title'][:60]}")
        print(f"      design: {item['techDesignUrl']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
