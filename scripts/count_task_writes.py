#!/usr/bin/env python3
"""Count the task writes (touched tasks) inside a measurement window.

The §3.3 "Task writes" cell of the Neon egress measurement record is filled
from this count, so the cell is never hand-typed.

Source of truth: the production Tasks API list route (the same route the
board uses), read at read time. The durable signal is the task row's own
`updatedAt`; the per-write change-event table (`TaskChangeEvent`) is pruned
at `TASKS_API_SSE_RETENTION_MS` (default 1 800 000 ms = 30 min), so an exact
per-write count for a 24-hour-old window is not recoverable - the count is
therefore a *stated proxy* (distinct task rows whose last write falls in the
window), not an exact write count.

The count is a LOWER BOUND: `updatedAt` is a monotonic last-write stamp, so a
row written inside the window and written again after the window closed has
its last write outside the window and drops out. Membership in [from, to) can
be lost but never regained. The omission grows with the lag between the
window's close and the snapshot, so the count file carries that lag
(`measured_at` and `lag_after_close_seconds`) and the record's cell carries
both - a later reader can see when the snapshot was taken.

`includeArchived=true` is required: the list route hides archived tasks by
default, and an archive is itself a write (kind='archived').

Credentials: the Tasks API client resolves the caller's own scoped token from
`OPENCLAW_AGENT_ID` (`<AGENT>_TASKS_API_APPROVAL_TOKEN`). This tool refuses
to run without an identifiable agent, so a caller's work is never attributed
to the shared service identity.

Usage:
  OPENCLAW_AGENT_ID=<agent> python3 scripts/count_task_writes.py \
      <from-ISO> <to-ISO> <out.json>
"""

import json
import os
import sys
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "agents" / "skills" / "ops" / "tasks-api"))
import tasks_api_client as C  # noqa: E402

PAGE_LIMIT = 200


def parse(ts: str) -> datetime:
    return datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def list_all(base: str) -> list:
    """Every task, archived included, across all pages."""
    out, cursor, pages = [], None, 0
    while True:
        params = {"limit": str(PAGE_LIMIT), "includeArchived": "true"}
        if cursor:
            params["cursor"] = cursor
        resp = C.api_request("GET", base, "/tasks?" + urllib.parse.urlencode(params))
        if not isinstance(resp, dict):
            break
        data = resp.get("data") or []
        out.extend(data)
        page = resp.get("page") or {}
        pages += 1
        if not page.get("hasNextPage") or not page.get("nextCursor"):
            break
        cursor = page["nextCursor"]
        if pages > 200:  # hard stop; a runaway cursor must not loop forever
            break
    return out


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__)
        return 2
    frm, to, out = sys.argv[1:4]
    lo, hi = parse(frm), parse(to)

    agent = C.resolve_agent_id()
    if not agent:
        print(
            "REFUSING TO RUN: the caller is not identifiable. Export "
            "OPENCLAW_AGENT_ID=<agent> so the Tasks API client selects that "
            "agent's own scoped credential (<AGENT>_TASKS_API_APPROVAL_TOKEN) "
            "instead of the shared service identity.",
            file=sys.stderr,
        )
        return 2

    base = C.get_base_url()
    tasks = list_all(base)

    touched, undated = [], []
    for t in tasks:
        raw = t.get("updatedAt")
        if not raw:
            undated.append(t.get("id"))
            continue
        ts = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        if lo <= ts < hi:
            touched.append({"id": t.get("id"), "updatedAt": raw})

    measured_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lag_seconds = int((parse(measured_at) - hi).total_seconds())

    result = {
        "source": "production tasks-api list route (includeArchived=true), task row `updatedAt`",
        "measured_at": measured_at,
        "window": {"from": frm, "to": to},
        "lag_after_close_seconds": lag_seconds,
        "tasks_listed": len(tasks),
        "tasks_without_updatedAt": undated,
        "tasks_touched_in_window": len(touched),
        "touched": sorted(touched, key=lambda x: x["updatedAt"]),
        "proxy_note": (
            "LOWER BOUND - distinct task rows whose last write falls in the window; "
            "rows written inside the window and written again after it closed are "
            "omitted (updatedAt is a monotonic last-write stamp, so membership can "
            "be lost but never regained) and the omission grows with the lag. The "
            "per-write change-event table is pruned at 30 min, so an exact per-write "
            "count is not recoverable for a past window."
        ),
    }
    json.dump(result, open(out, "w"), indent=2)
    print(
        json.dumps(
            {
                "out": out,
                "agent": agent,
                "measured_at": measured_at,
                "lag_after_close_seconds": lag_seconds,
                "tasks_listed": result["tasks_listed"],
                "tasks_touched_in_window": result["tasks_touched_in_window"],
                "without_updatedAt": len(undated),
                "first_touched": result["touched"][0] if result["touched"] else None,
                "last_touched": result["touched"][-1] if result["touched"] else None,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
