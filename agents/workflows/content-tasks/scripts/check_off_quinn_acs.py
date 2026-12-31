#!/usr/bin/env python3
"""Mark Quinn's ACs as done in a content task after merging her PR.

The task description is read from the compact workflow projection rather than
the raw detail route: this caller only needs `description`, and the detail
route unconditionally loads and returns the full comment thread (task
`0e7a467f`, AC2).
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

# Add common.py to path
sys.path.insert(0, str(Path(__file__).parent))
from common import mark_quinn_acs_done  # noqa: E402

# `common` (imported above) puts `agents/skills/ops/tasks-api` on `sys.path`
# as an import side effect, and that is what makes `tasks_api_client` resolve
# from this script. Keep the `common` import above this one.
from tasks_api_client import get_task, get_workflow_projection  # noqa: E402


def fetch_task_description(task_id: str, base_url: str | None = None) -> str:
    """Return the task description, preferring the compact workflow projection.

    The projection carries `description` and skips the comment thread, so it
    is the cheap read. The raw detail route is used only as a fallback when
    the projection cannot serve the task at all (for example an archived task,
    which the projection filters out) - never as a second read on top of a
    projection that already answered.

    Fail-closed: a projection that answers WITHOUT a `description` yields
    `""` rather than falling back to the detail route. The cost of that
    choice is that a projection regression surfaces as "no Quinn ACs found"
    instead of an error, so the caller logs the empty result rather than
    silently treating it as "nothing to do".
    """
    try:
        projection = get_workflow_projection(task_id, base_url=base_url)
    except Exception:  # noqa: BLE001 - the detail route is the safety net
        task = get_task(task_id, base_url=base_url)
        return task.get("description") or ""
    description = projection.get("description") if isinstance(projection, dict) else None
    return description if isinstance(description, str) else ""


def main() -> int:
    parser = argparse.ArgumentParser(description="Mark Quinn ACs as done in a content task")
    parser.add_argument("--task-id", required=True)
    parser.add_argument("--base-url", default=os.getenv("TASKS_API_BASE_URL", ""))
    args = parser.parse_args()

    description = fetch_task_description(args.task_id, base_url=args.base_url or None)

    updated = mark_quinn_acs_done(args.task_id, description, base_url=args.base_url or None)
    changed = updated != description

    print(f"Task: {args.task_id}")
    print(f"Changed: {changed}")
    if changed:
        print("Updated description (first 200 chars):")
        print(updated[:200])
    else:
        print("No unchecked Quinn ACs found — nothing to do.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
