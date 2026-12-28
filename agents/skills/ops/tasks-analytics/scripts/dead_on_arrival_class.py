#!/usr/bin/env python3
"""Count the dead-on-arrival class over the WHOLE live task population.

A `code` task filed without a `[tech-design]` / `[tech-design-not-required]`
marker comment is **dead on arrival**: the code-task lobster refuses to
orchestrate it, so it never starts. The class is only visible by reading every
task's LATEST `[lobster-state]` blob, which is what this script does.

Task 01e0958e AC4: "The class is countable over the whole live population, not
only over the rows a windowed tally happens to reach ... counted and reported
with its task ids, so the rate is visible without reading each task."

Two detector traps are guarded against explicitly, because both have already
produced a published WRONG number for this class:

1. **History scanning** counts a REPAIRED task as an instance. A task that was
   born dead and later released keeps its original failure comment forever, so
   a detector that asks "does ANY lobster-state comment carry the defect?"
   prints the class size inflated (once measured: 40 instead of 15). Only the
   LATEST `[lobster-state]` comment describes the CURRENT state, so this script
   sorts by `createdAt` and reads only the last one.

2. **Token-in-defect-text.** The lobster's failure message quotes the marker
   tokens verbatim ("Missing task comment `[tech-design] <url>` or
   `[tech-design-not-required] <reason>`."), so a substring search over a
   task's comment text finds the marker inside the comment that REPORTS the
   marker's ABSENCE, and classifies every instance as already-released (once
   measured: class size 0 for a class that was still 15). The marker test here
   is anchored to a comment whose text STARTS with a marker token.

Usage:

    set -a; [ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"; set +a
    python3 agents/skills/ops/tasks-analytics/scripts/dead_on_arrival_class.py

Prints one JSON object to stdout:

    {
      "classSize": 15,
      "instances": [{"id": "...", "title": "...", "assignee": "...",
                     "priority": "urgent", "status": "open",
                     "createdAt": "...", "ageDays": 6.2,
                     "fingerprint": "...", "lobsterStateAt": "..."}],
      "neverOrchestratedWithAnyFingerprint": {"count": 16, "ids": [...]},
      "population": {"rows": 443, "codeRows": 211, "activeCodeRows": 59},
      "traffic": {"newestTaskAt": "...", "filedPerDay": {...}},
      "readErrors": []
    }

Exit code is 0 on a clean sweep and 1 if any task detail read failed (an
incomplete population must never be published as a class size).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime
import json
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from _common import fetch, parse_iso  # noqa: E402

# The dead-on-arrival fingerprint. Matched as a PREFIX because the lobster
# appends a trailing sentence when the message has more than one cause.
DEAD_ON_ARRIVAL_FINGERPRINT = (
    "Missing task comment `[tech-design] <url>` or `[tech-design-not-required] <reason>`."
)

# A marker comment BEGINS with one of these tokens. Never test for a bare
# substring anywhere in a comment's text - the failure message quotes both
# tokens verbatim (detector trap 2).
MARKER_PREFIXES = ("[tech-design]", "[tech-design-not-required]")

LOBSTER_STATE_MARKER = "[lobster-state]"

ACTIVE_STATUSES = ("open", "ready", "doing", "acceptance")

_JSON_BLOCK = re.compile(r"```json\s*(?P<body>\{.*?\})\s*```", re.DOTALL)


def _comment_text(comment: dict) -> str:
    for key in ("text", "body", "content"):
        value = comment.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return ""


def parse_lobster_state(comment_text: str) -> dict | None:
    """Return the state blob from a `[lobster-state]` comment, else None.

    The comment is a marker line followed by a fenced ```json block. Anything
    that is not a marker line, or whose block does not parse, yields None
    rather than a partially-filled dict - a missing state is a fact, not a
    default-constructed one.
    """
    if not comment_text:
        return None
    stripped = comment_text.lstrip()
    if not stripped.startswith(LOBSTER_STATE_MARKER):
        return None
    match = _JSON_BLOCK.search(comment_text)
    if not match:
        return None
    try:
        state = json.loads(match.group("body"))
    except json.JSONDecodeError:
        return None
    return state if isinstance(state, dict) else None


def latest_lobster_state(comments: list[dict]) -> tuple[dict | None, str | None]:
    """Return (state, timestamp) of the LATEST `[lobster-state]` comment.

    Only the newest state blob describes the current state; older blobs are
    history (detector trap 1). Comments with no usable `createdAt` sort first
    so they can never win the "latest" slot.
    """
    best_state: dict | None = None
    best_at: str | None = None
    for comment in comments or []:
        state = parse_lobster_state(_comment_text(comment))
        if state is None:
            continue
        at = comment.get("createdAt") or ""
        if best_at is None or at >= best_at:
            best_state, best_at = state, at
    return best_state, best_at


def has_marker(comments: list[dict]) -> bool:
    """True when a MARKER comment exists (text starts with a marker token).

    Anchored to the comment's prefix on purpose: the lobster's own failure
    message quotes the marker tokens, so a substring test anywhere in the text
    would find the marker inside the defect report (detector trap 2).
    """
    for comment in comments or []:
        text = _comment_text(comment).lstrip()
        if text.startswith(MARKER_PREFIXES):
            return True
    return False


def is_dead_on_arrival(state: dict | None) -> bool:
    """The class predicate: the marker fingerprint, never orchestrated, no PRs.

    All three conditions are required. `lastOrchestratedAt is None` means the
    lobster never handed the task over; an empty `prUrls` means nothing was
    ever delivered against it.
    """
    if not state:
        return False
    fingerprint = state.get("failureFingerprint") or ""
    if not isinstance(fingerprint, str):
        return False
    if not fingerprint.startswith(DEAD_ON_ARRIVAL_FINGERPRINT):
        return False
    if state.get("lastOrchestratedAt") is not None:
        return False
    pr_urls = state.get("prUrls")
    return pr_urls == []


def is_never_orchestrated_with_fingerprint(state: dict | None) -> bool:
    """AC4's literal predicate: ANY failureFingerprint + never orchestrated + no PRs.

    Broader than the marker class - it also catches a task held by a different
    gate. Reported separately so the two figures are never conflated.
    """
    if not state:
        return False
    if not state.get("failureFingerprint"):
        return False
    if state.get("lastOrchestratedAt") is not None:
        return False
    return state.get("prUrls") == []


def _age_days(created_at: str | None, now: datetime.datetime) -> float | None:
    if not created_at:
        return None
    try:
        created = parse_iso(created_at)
    except ValueError:
        return None
    return round((now - created).total_seconds() / 86400.0, 2)


def classify(row: dict, detail: dict, now: datetime.datetime) -> dict:
    """Build one instance record for a task row + its detail payload."""
    comments = detail.get("comments") or []
    state, state_at = latest_lobster_state(comments)
    fingerprint = (state or {}).get("failureFingerprint") or ""
    return {
        "id": row.get("id"),
        "title": row.get("title"),
        "assignee": row.get("assignee"),
        "priority": row.get("priority"),
        "status": row.get("status"),
        "createdAt": row.get("createdAt"),
        "ageDays": _age_days(row.get("createdAt"), now),
        "fingerprint": fingerprint,
        "lobsterStateAt": state_at,
        "hasMarkerComment": has_marker(comments),
        "deadOnArrival": is_dead_on_arrival(state),
        "neverOrchestratedWithFingerprint": is_never_orchestrated_with_fingerprint(state),
    }


def _fetch_detail(task_id: str) -> dict:
    payload = fetch(f"/tasks/{task_id}")
    data = payload.get("data") if isinstance(payload, dict) else None
    return data if isinstance(data, dict) else {}


def sweep(
    base_url: str | None = None,
    limit: int = 2000,
    traffic_days: int = 14,
    workers: int = 8,
) -> dict:
    """Measure the class over the whole population and return the report."""
    now = datetime.datetime.now(datetime.timezone.utc)
    # An UNCONDITIONAL read of the population: the list route is ETag-cached
    # elsewhere, and a class size measured off a cached population is a class
    # size measured off a board that may have moved.
    payload = fetch(f"/tasks?limit={limit}", base_url)
    rows = payload.get("data") or []
    live_rows = [r for r in rows if not r.get("archivedAt")]
    code_rows = [r for r in live_rows if r.get("taskType") == "code"]
    active = [
        r
        for r in code_rows
        if (r.get("status") in ACTIVE_STATUSES) and not r.get("archivedAt")
    ]

    read_errors: list[dict] = []
    instances: list[dict] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(_fetch_detail, row["id"]): row for row in active}
        for future in concurrent.futures.as_completed(futures):
            row = futures[future]
            try:
                detail = future.result()
            except Exception as exc:  # noqa: BLE001
                read_errors.append({"id": row.get("id"), "error": str(exc)})
                continue
            instances.append(classify(row, detail, now))

    instances.sort(key=lambda i: (i.get("createdAt") or "", i.get("id") or ""))
    dead = [i for i in instances if i["deadOnArrival"]]
    never_orchestrated = [
        i for i in instances if i["neverOrchestratedWithFingerprint"]
    ]

    filed_per_day: dict[str, int] = {}
    for row in live_rows:
        created = row.get("createdAt")
        if not created:
            continue
        day = created[:10]
        filed_per_day[day] = filed_per_day.get(day, 0) + 1
    recent_days = sorted(filed_per_day)[-traffic_days:]
    newest = max((r.get("createdAt") or "" for r in live_rows), default="")

    return {
        "measuredAt": now.isoformat().replace("+00:00", "Z"),
        "classSize": len(dead),
        "instances": dead,
        "allInstanceStates": instances,
        "neverOrchestratedWithAnyFingerprint": {
            "count": len(never_orchestrated),
            "ids": [i["id"] for i in never_orchestrated],
        },
        "population": {
            "rows": len(rows),
            "liveRows": len(live_rows),
            "codeRows": len(code_rows),
            "activeCodeRows": len(active),
        },
        "traffic": {
            "newestTaskAt": newest,
            "filedPerDay": {day: filed_per_day[day] for day in recent_days},
        },
        "readErrors": read_errors,
    }


def compare_to_baseline(report: dict, baseline_ids: list[str]) -> dict:
    """Diff this measurement against the previous pass's authoritative id list."""
    current = {i["id"] for i in report["instances"]}
    baseline = set(baseline_ids)
    return {
        "new": sorted(current - baseline),
        "fixed": sorted(baseline - current),
        "unchanged": sorted(current & baseline),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--baseline", help="JSON file with a previous pass's id list")
    parser.add_argument("--out", help="write the report JSON to this path")
    parser.add_argument("--limit", type=int, default=2000)
    parser.add_argument("--traffic-days", type=int, default=14)
    args = parser.parse_args(argv)

    report = sweep(limit=args.limit, traffic_days=args.traffic_days)

    if args.baseline:
        baseline = json.loads(pathlib.Path(args.baseline).read_text())
        ids = baseline.get("instanceIds") if isinstance(baseline, dict) else baseline
        report["baselineComparison"] = compare_to_baseline(report, list(ids or []))

    text = json.dumps(report, indent=2, sort_keys=False)
    if args.out:
        pathlib.Path(args.out).write_text(text + "\n")
    print(text)

    if report["readErrors"]:
        print(
            f"INCOMPLETE: {len(report['readErrors'])} task reads failed; "
            "this population must not be published as a class size.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
