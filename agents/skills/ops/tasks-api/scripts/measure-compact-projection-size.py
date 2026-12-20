#!/usr/bin/env python3
"""Measure the compact workflow projection against the full task detail.

Task feb028e2 (AC2): "For the busiest tasks on the production board, the compact
task response is at least 10x smaller than the full task detail (measured
2026-12-16 on production: 85 186 bytes full detail, 3 136 bytes compact for the
same task)."

The approved tech design's verification matrix names this artefact: "a
repeatable measurement script in `agents/skills/ops/tasks-api/scripts/` and its
recorded output" (docs/specs/agent-compact-task-reads-tech-design.md). This file
is that script.

For the SAME task id it measures the transferred body bytes of:

    full detail     GET /tasks/:id                     (the whole comment thread)
    compact         GET /tasks/:id/workflow-projection (derived facts only)

"Busiest" is defined by the measured full-detail size: the biggest detail
payload is the biggest comment thread, and that thread is the traffic AC2 is
about. Candidates come from the board list route (cheap summary rows); each
candidate's full detail is then measured, so the ranking is by measured bytes
and not by a guess. No `Accept-Encoding` is sent, so the measured bytes are
identity-encoded and comparable with the recorded baseline.

Exit status is 0 when every measured task clears the ratio floor, and 1 when
any task fails or could not be measured.

Usage:

    measure-compact-projection-size.py                     # discover + report
    measure-compact-projection-size.py --task-id <uuid>    # measure one task
    measure-compact-projection-size.py --json --out r.json  # machine-readable

Environment:
    TASKS_API_BASE_URL              the live Tasks API route
    ROWAN_TASKS_API_APPROVAL_TOKEN  bearer token for the read routes
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import urllib.error
import urllib.parse
import urllib.request

# The recorded production baseline the AC names (2026-12-16, same task):
# 85 186 bytes full detail, 3 136 bytes compact.
BASELINE_FULL_BYTES = 85186
BASELINE_COMPACT_BYTES = 3136
# The AC's own floor: "at least 10x smaller than the full task detail".
MIN_RATIO = 10.0


class MeasurementError(RuntimeError):
    """A route could not be measured (transport error or non-200 status)."""


def ratio(full_bytes: int, compact_bytes: int) -> float:
    """Bytes of full detail per byte of compact projection.

    A zero-byte compact response is a measurement failure, not an infinite
    ratio, so it raises rather than silently reporting a perfect score.
    """
    if compact_bytes <= 0:
        raise MeasurementError("compact response measured 0 bytes")
    if full_bytes <= 0:
        raise MeasurementError("full detail response measured 0 bytes")
    return full_bytes / compact_bytes


def verdict(
    full_bytes: int,
    compact_bytes: int,
    min_ratio: float = MIN_RATIO,
    baseline_full: int = BASELINE_FULL_BYTES,
    baseline_compact: int = BASELINE_COMPACT_BYTES,
) -> dict:
    """Compare one measurement against the AC floor and the recorded baseline.

    The gate is the AC's own floor (`min_ratio`), because the AC says "at least
    10x smaller". The recorded baseline is reported next to it so a reader can
    see whether the ratio still holds the 2026-12-16 measurement; the baseline
    comparison is informational and never fails the run on its own.
    """
    measured = ratio(full_bytes, compact_bytes)
    baseline = ratio(baseline_full, baseline_compact)
    return {
        "fullBytes": full_bytes,
        "compactBytes": compact_bytes,
        "ratio": round(measured, 3),
        "minRatio": min_ratio,
        "passesFloor": measured >= min_ratio,
        "baselineFullBytes": baseline_full,
        "baselineCompactBytes": baseline_compact,
        "baselineRatio": round(baseline, 3),
        "holdsBaseline": measured >= baseline,
    }


class TasksApi:
    """Minimal read-only Tasks API client that records transferred body bytes."""

    def __init__(
        self,
        base_url: str,
        token: str,
        timeout: int = 60,
        min_ratio: float = MIN_RATIO,
        baseline_full: int = BASELINE_FULL_BYTES,
        baseline_compact: int = BASELINE_COMPACT_BYTES,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        # The requested floor and baseline are carried here, not re-read at the
        # call site, so a measurement can never be graded against a different
        # floor than the one the caller asked for.
        self.min_ratio = min_ratio
        self.baseline_full = baseline_full
        self.baseline_compact = baseline_compact
        # A proxy-free opener: the live route is not reachable through one.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _get(self, path: str) -> tuple[int, bytes]:
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:  # 4xx/5xx carry a body too
            body = error.read()
            raise MeasurementError(
                f"GET {path} -> HTTP {error.code} ({len(body)} bytes)"
            ) from error
        except urllib.error.URLError as error:
            raise MeasurementError(f"GET {path} -> {error.reason}") from error

    def measure(self, task_id: str) -> dict:
        """Measure full detail and compact projection for one task id."""
        status, full_raw = self._get(f"/tasks/{task_id}")
        if status != 200:
            raise MeasurementError(f"GET /tasks/{task_id} -> HTTP {status}")
        compact_status, compact_raw = self._get(
            f"/tasks/{task_id}/workflow-projection"
        )
        if compact_status != 200:
            raise MeasurementError(
                f"GET /tasks/{task_id}/workflow-projection -> HTTP {compact_status}"
            )
        result = verdict(
            len(full_raw),
            len(compact_raw),
            self.min_ratio,
            self.baseline_full,
            self.baseline_compact,
        )
        result["taskId"] = task_id
        result["fullStatus"] = status
        result["compactStatus"] = compact_status
        return result

    def list_candidates(self, limit: int) -> list[str]:
        """Collect task ids from the board list route (summary rows only)."""
        ids: list[str] = []
        cursor: str | None = None
        seen_cursors: set[str] = set()
        while len(ids) < limit:
            query = {"limit": str(min(50, limit - len(ids)))}
            if cursor:
                query["cursor"] = cursor
            status, raw = self._get(f"/tasks?{urllib.parse.urlencode(query)}")
            if status != 200:
                raise MeasurementError(f"GET /tasks -> HTTP {status}")
            payload = json.loads(raw.decode())
            rows = payload.get("data")
            if isinstance(rows, dict):
                rows = rows.get("tasks") or []
            if not rows:
                break
            fresh = [
                row["id"]
                for row in rows
                if row.get("id") and row["id"] not in ids
            ]
            if not fresh:
                # The page repeated itself: the list is exhausted rather than
                # looping forever on a cursor that does not advance.
                break
            ids.extend(fresh)
            page = payload.get("page") or {}
            cursor = page.get("nextCursor") or page.get("cursor")
            if not cursor or cursor in seen_cursors:
                # No cursor, or the same cursor again: the list is exhausted
                # rather than looping forever on a repeated page.
                break
            seen_cursors.add(cursor)
        return ids[:limit]


def read_env() -> tuple[str, str]:
    """Read the base URL and the bearer token from the environment."""
    base_url = os.environ.get("TASKS_API_BASE_URL", "").strip()
    token = os.environ.get("ROWAN_TASKS_API_APPROVAL_TOKEN", "").strip()
    if not base_url or not token:
        raise MeasurementError(
            "TASKS_API_BASE_URL and ROWAN_TASKS_API_APPROVAL_TOKEN must be set"
        )
    return base_url, token


def report(
    measurements: list[dict],
    min_ratio: float,
    errors: list[dict] | None = None,
) -> int:
    """Print the human-readable report. Returns the process exit status.

    An unmeasured candidate is a candidate whose ratio is unknown, not a
    candidate that passed: a run with an incomplete sample fails closed.
    """
    errors = errors or []
    print("AC2 — compact task response vs full task detail (production)")
    print(
        f"{'task':<38} {'full B':>9} {'compact B':>10} {'ratio':>8}  floor"
    )
    for measurement in measurements:
        task_id = measurement.get("taskId", "-")
        print(
            f"{task_id:<38} {measurement['fullBytes']:>9} "
            f"{measurement['compactBytes']:>10} {measurement['ratio']:>8.2f}  "
            f"{'PASS' if measurement['passesFloor'] else 'FAIL'}"
        )
    if not measurements:
        print("no task was measured")
        return 1
    worst = min(measurements, key=lambda item: item["ratio"])
    floor = min_ratio
    print(
        f"\nworst ratio {worst['ratio']:.2f}x (floor {floor:.2f}x, "
        f"recorded baseline {worst['baselineRatio']:.2f}x — "
        f"{'held' if worst['holdsBaseline'] else 'NOT held'})"
    )
    failures = [item for item in measurements if not item["passesFloor"]]
    status = 0
    if failures:
        print(
            "FAIL: "
            + ", ".join(
                f"{item.get('taskId', '-')} {item['ratio']:.2f}x" for item in failures
            )
        )
        status = 1
    if errors:
        print(
            f"FAIL: {len(errors)} candidate(s) could not be measured — the "
            "sample is incomplete, so it cannot pass the gate:"
        )
        for error in errors:
            print(f"  {error.get('taskId', '-')}: {error.get('error', 'unknown')}")
        status = 1
    if status == 0:
        print(
            f"PASS: {len(measurements)} task(s) at or above {floor:.2f}x "
            f"(compact is at least {floor:.0f}x smaller than the full detail)"
        )
    return status


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Measure the compact workflow projection against the full detail."
    )
    parser.add_argument("--task-id", action="append", default=[], dest="task_ids")
    parser.add_argument(
        "--discover",
        type=int,
        default=25,
        help="how many board list rows to scan for the busiest tasks (default 25)",
    )
    parser.add_argument(
        "--top",
        type=int,
        default=3,
        help="how many busiest tasks to report (default 3)",
    )
    parser.add_argument("--min-ratio", type=float, default=MIN_RATIO)
    parser.add_argument("--baseline-full", type=int, default=BASELINE_FULL_BYTES)
    parser.add_argument("--baseline-compact", type=int, default=BASELINE_COMPACT_BYTES)
    parser.add_argument("--json", action="store_true", help="print the raw JSON report")
    parser.add_argument("--out", help="write the JSON report to this path")
    args = parser.parse_args(argv)

    try:
        base_url, token = read_env()
    except MeasurementError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 2

    client = TasksApi(
        base_url,
        token,
        min_ratio=args.min_ratio,
        baseline_full=args.baseline_full,
        baseline_compact=args.baseline_compact,
    )
    measurements: list[dict] = []
    errors: list[dict] = []

    def measure(task_id: str) -> None:
        try:
            measurements.append(client.measure(task_id))
        except MeasurementError as error:
            errors.append({"taskId": task_id, "error": str(error)})

    try:
        if args.task_ids:
            for task_id in args.task_ids:
                measure(task_id)
        else:
            candidates = client.list_candidates(args.discover)
            for task_id in candidates:
                measure(task_id)
            # "Busiest" = biggest measured full detail = biggest comment thread.
            measurements.sort(key=lambda item: item["fullBytes"], reverse=True)
            measurements = measurements[: args.top]
    except MeasurementError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 2

    if errors:
        print("measured with errors:", file=sys.stderr)
        for error in errors:
            print(f"  {error['taskId']}: {error['error']}", file=sys.stderr)

    payload = {
        "measurements": measurements,
        "errors": errors,
        "minRatio": args.min_ratio,
        "baselineFullBytes": args.baseline_full,
        "baselineCompactBytes": args.baseline_compact,
    }
    if args.out:
        pathlib.Path(args.out).write_text(json.dumps(payload, indent=1) + "\n")
    if args.json:
        print(json.dumps(payload, indent=1))
        # An incomplete sample cannot pass: an unmeasured candidate is a
        # candidate whose ratio is unknown, not a candidate that passed.
        if errors:
            return 1
        return (
            0
            if measurements and all(item["passesFloor"] for item in measurements)
            else 1
        )
    return report(measurements, args.min_ratio, errors)


if __name__ == "__main__":
    raise SystemExit(main())
