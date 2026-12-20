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

Two ranking modes are available:

    get     rank by pulling each candidate's full detail body (the default).
    head    rank by a HEAD probe: the server computes the same detail
            payload for HEAD as for GET and reports its size in
            `Content-Length`, so a whole board is ranked by measured size
            for zero body bytes.

`head` is validated in-band rather than asserted in prose: every task the
artefact then measures with GET must report the same byte count its HEAD
probe announced, or the run fails closed. A ranking that disagrees with the
bodies it ranks is a broken ranking, not a passing measurement.

The board-wide ratio is published only when the compact measurements cover
the ranked set and none of them failed; otherwise `boardWideRatio` is null
and `boardWideRatioOmittedReason` says why. A ratio whose numerator sums
every ranked row while its denominator silently drops the rows that failed is
overstated in exactly the run that failed.

Exit status is 0 when every measured task clears the ratio floor, and 1 when
any task fails or could not be measured.

Usage:

    measure-compact-projection-size.py                     # discover + report
    measure-compact-projection-size.py --task-id <uuid>    # measure one task
    measure-compact-projection-size.py --json --out r.json  # machine-readable

    # whole board, ranked body-free, compact route measured for every row:
    measure-compact-projection-size.py --rank-mode head --discover 0 \
        --top 12 --compact-all --json --out report.json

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
# How the board is ranked before the busiest tasks are measured.
RANK_MODE_GET = "get"
RANK_MODE_HEAD = "head"


class MeasurementError(RuntimeError):
    """A route could not be measured (transport error or non-200 status)."""


def head_ranking(
    client: "TasksApi", task_ids: list[str]
) -> tuple[list[tuple[str, int]], list[dict]]:
    """Rank task ids by the size of their full-detail payload, body-free.

    Returns (ranking, failures) where the ranking is a list of (task id,
    announced size) pairs, largest first. A task whose HEAD probe fails is
    reported rather than ranked: an unrankable task has an unknown size, not
    a small one, and dropping it silently would understate the board.
    """
    sizes: list[tuple[str, int]] = []
    failures: list[dict] = []
    for task_id in task_ids:
        try:
            sizes.append((task_id, client.head_size(task_id)))
        except MeasurementError as error:
            failures.append({"taskId": task_id, "error": str(error)})
    sizes.sort(key=lambda item: item[1], reverse=True)
    return sizes, failures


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

    def head_size(self, task_id: str) -> int:
        """The full-detail payload's size, without transferring the payload.

        The server computes the same detail payload for HEAD as for GET and
        reports its size in `Content-Length`, so a board of hundreds of tasks
        can be ranked by measured detail size for zero body bytes.
        """
        request = urllib.request.Request(
            f"{self.base_url}/tasks/{task_id}",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Accept": "application/json",
            },
            method="HEAD",
        )
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                status = response.status
                raw = response.headers.get("Content-Length")
        except urllib.error.HTTPError as error:
            raise MeasurementError(
                f"HEAD /tasks/{task_id} -> HTTP {error.code}"
            ) from error
        except urllib.error.URLError as error:
            raise MeasurementError(f"HEAD /tasks/{task_id} -> {error.reason}") from error
        if status != 200:
            raise MeasurementError(f"HEAD /tasks/{task_id} -> HTTP {status}")
        if raw is None:
            raise MeasurementError(
                f"HEAD /tasks/{task_id} -> no Content-Length header"
            )
        try:
            return int(raw)
        except ValueError as error:
            raise MeasurementError(
                f"HEAD /tasks/{task_id} -> Content-Length {raw!r} is not an integer"
            ) from error

    def measure_compact(self, task_id: str) -> dict:
        """Measure only the compact projection's body size for one task id."""
        status, compact_raw = self._get(f"/tasks/{task_id}/workflow-projection")
        if status != 200:
            raise MeasurementError(
                f"GET /tasks/{task_id}/workflow-projection -> HTTP {status}"
            )
        return {
            "taskId": task_id,
            "compactBytes": len(compact_raw),
            "compactStatus": status,
        }

    def list_candidates(self, limit: int | None) -> list[str]:
        """Collect task ids from the board list route (summary rows only).

        `limit=None` collects every row the board exposes.
        """
        ids: list[str] = []
        cursor: str | None = None
        seen_cursors: set[str] = set()
        while limit is None or len(ids) < limit:
            page_size = 50 if limit is None else min(50, limit - len(ids))
            query = {"limit": str(page_size)}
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
    rank_mode: str = RANK_MODE_GET,
) -> int:
    """Print the human-readable report. Returns the process exit status.

    An unmeasured candidate is a candidate whose ratio is unknown, not a
    candidate that passed: a run with an incomplete sample fails closed.
    """
    errors = errors or []
    print("AC2 — compact task response vs full task detail (production)")
    if rank_mode == RANK_MODE_HEAD:
        print("ranking: head (HEAD Content-Length, zero body bytes)")
    else:
        print("ranking: get (full detail body bytes)")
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
        help=(
            "how many board list rows to scan for the busiest tasks; 0 scans "
            "every row the board exposes (default 25)"
        ),
    )
    parser.add_argument(
        "--rank-mode",
        choices=(RANK_MODE_GET, RANK_MODE_HEAD),
        default=RANK_MODE_GET,
        help=(
            "how the board is ranked before the busiest tasks are measured: "
            "'get' pulls each candidate's full detail body; 'head' ranks by "
            "the Content-Length of a HEAD probe, transferring zero body bytes"
        ),
    )
    parser.add_argument(
        "--compact-all",
        action="store_true",
        help=(
            "also measure the compact route for every ranked row, so the "
            "board-wide floor is reproducible from this artefact alone; the "
            "board-wide ratio is published only when those measurements "
            "cover the ranked set and none of them failed"
        ),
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
    compact_all: list[dict] = []
    compact_errors: list[dict] = []
    ranking: list[tuple[str, int]] = []
    board_rows = 0
    ranking_source = ""
    validated_rows = 0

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
            candidates = client.list_candidates(args.discover or None)
            board_rows = len(candidates)
            if args.rank_mode == RANK_MODE_HEAD:
                # Rank the board by the size its HEAD probes announce, then
                # pull only the bodies of the tasks that are measured.
                ranking, head_failures = head_ranking(client, candidates)
                errors.extend(head_failures)
                ranking_source = "HEAD Content-Length announced by a HEAD probe"
                head_sizes = dict(ranking)
                for task_id, _ in ranking[: args.top]:
                    measure(task_id)
                # The ranking is only trustworthy if the bodies it ranked
                # agree with the sizes the HEAD probes announced.
                for item in measurements:
                    announced = head_sizes.get(item["taskId"])
                    if announced is not None and announced != item["fullBytes"]:
                        errors.append(
                            {
                                "taskId": item["taskId"],
                                "error": (
                                    f"HEAD Content-Length {announced} != measured "
                                    f"full detail {item['fullBytes']} bytes"
                                ),
                            }
                        )
                    else:
                        validated_rows += 1
            else:
                for task_id in candidates:
                    measure(task_id)
                # "Busiest" = biggest measured full detail = biggest comment thread.
                # The whole ranking is kept, not just the reported top: this
                # run measured the whole board, and a report that says
                # "ranked nothing" is a false statement about a board it
                # ranked.
                ranked = sorted(
                    measurements, key=lambda item: item["fullBytes"], reverse=True
                )
                ranking = [(item["taskId"], item["fullBytes"]) for item in ranked]
                ranking_source = "GET-measured full detail bytes"
                validated_rows = len(ranked)
                measurements = ranked[: args.top]
            if args.compact_all:
                # The compact route is pulled for every ranked row, in both
                # ranking modes: the board-wide figure is only comparable
                # across a set the compact measurements actually cover. In
                # `get` mode the reported top rows are therefore fetched
                # twice — once for their own ratio, once for the
                # board-wide denominator — so that every denominator byte
                # comes from this one pass.
                for task_id, _ in ranking:
                    try:
                        compact_all.append(client.measure_compact(task_id))
                    except MeasurementError as error:
                        compact_errors.append(
                            {"taskId": task_id, "error": str(error)}
                        )
                        errors.append({"taskId": task_id, "error": str(error)})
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
        "rankMode": args.rank_mode,
        "rankingSource": ranking_source,
        "rankedRows": len(ranking),
        "boardRows": board_rows,
        "ranking": [
            {"taskId": task_id, "fullBytes": size} for task_id, size in ranking
        ],
        "rankedFullBytesTotal": sum(size for _, size in ranking),
    }
    if args.compact_all:
        payload["compactAll"] = compact_all
        payload["compactAllBytes"] = sum(
            item["compactBytes"] for item in compact_all
        )
        compact_failures = len(compact_errors)
        covers_ranked_set = len(compact_all) == len(ranking)
        payload["compactCoverage"] = {
            "boardRows": board_rows,
            "rankedRows": len(ranking),
            "compactRows": len(compact_all),
            "compactErrors": compact_failures,
            "rowsNotRanked": board_rows - len(ranking),
            "coversRankedSet": covers_ranked_set,
        }
        if (
            covers_ranked_set
            and not compact_failures
            and payload["compactAllBytes"] > 0
            and payload["rankedFullBytesTotal"] > 0
        ):
            # The board-wide ratio: every ranked row's full-detail size
            # against every ranked row's compact size. It is published only
            # when the compact measurements cover the ranked set and none of
            # them failed: a ratio whose numerator sums every ranked row
            # while its denominator silently drops the rows that failed is
            # overstated in exactly the run that failed.
            payload["boardWideRatio"] = round(
                payload["rankedFullBytesTotal"] / payload["compactAllBytes"], 4
            )
            payload["boardWideRatioBasis"] = {
                "numeratorBytes": payload["rankedFullBytesTotal"],
                "numeratorSource": ranking_source,
                "denominatorBytes": payload["compactAllBytes"],
                "denominatorSource": "GET-measured compact payload bytes",
                "measuredRows": len(measurements),
                "inBandValidatedRows": validated_rows,
                "note": (
                    "the two sides are measured in different passes of one "
                    "run, so the figure is not a simultaneous measurement of "
                    "one instant; only the in-band validated rows were "
                    "confirmed against the ranking that chose them"
                ),
            }
        else:
            payload["boardWideRatio"] = None
            payload["boardWideRatioOmittedReason"] = (
                "the compact measurements do not cover the ranked set "
                f"({len(compact_all)} of {len(ranking)} rows measured, "
                f"{compact_failures} compact measurement(s) failed), so this "
                "run cannot stand behind a board-wide ratio"
            )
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
    return report(measurements, args.min_ratio, errors, args.rank_mode)


if __name__ == "__main__":
    raise SystemExit(main())
