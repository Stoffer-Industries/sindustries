#!/usr/bin/env python3
"""Build the AC1 queue-projection admissibility artifact from the local ledger.

A measured hour is admissible only when at least one projection queue pass
completed in that hour, every completed pass reported zero omissions, and no
pass that started in the hour was left incomplete. The checker writes its JSON
artifact even when inadmissible, then exits non-zero so capture/fill can fail
closed without losing the evidence explaining why.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

DEFAULT_LEDGER = Path.home() / ".openclaw" / "state" / "task-projection-runs.jsonl"


def parse_ts(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError(f"timestamp has no timezone: {value}")
    return parsed.astimezone(timezone.utc)


def fmt_ts(value: datetime) -> str:
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def hour_floor(value: datetime) -> datetime:
    return value.replace(minute=0, second=0, microsecond=0)


def load_events(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        raise ValueError(f"projection ledger does not exist: {path}")
    events: list[dict[str, Any]] = []
    for line_no, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not raw.strip():
            continue
        try:
            event = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON on ledger line {line_no}: {exc}") from exc
        if not isinstance(event, dict):
            raise ValueError(f"ledger line {line_no} is not an object")
        events.append(event)
    return events


def build_artifact(events: list[dict[str, Any]], start: datetime, end: datetime) -> dict[str, Any]:
    if start != hour_floor(start) or end != hour_floor(end):
        raise ValueError("window boundaries must be UTC hour boundaries")
    if end - start != timedelta(hours=24):
        raise ValueError("projection admissibility requires an exact 24-hour window")

    starts: dict[str, dict[str, Any]] = {}
    completes: dict[str, dict[str, Any]] = {}
    for event in events:
        run_id = str(event.get("runId") or "")
        kind = event.get("event")
        if not run_id or kind not in {"start", "complete"}:
            continue
        target = starts if kind == "start" else completes
        if run_id in target:
            raise ValueError(f"duplicate {kind} event for run {run_id}")
        target[run_id] = event

    buckets = []
    reasons: list[str] = []
    covered_run_ids: set[str] = set()

    for index in range(24):
        hour_start = start + timedelta(hours=index)
        hour_end = hour_start + timedelta(hours=1)
        completed_rows = []
        incomplete_rows = []
        omitted_ids: set[str] = set()

        for run_id, start_event in starts.items():
            started = parse_ts(str(start_event.get("startedAt")))
            complete_event = completes.get(run_id)
            if complete_event is None:
                if hour_start <= started < hour_end:
                    incomplete_rows.append({"runId": run_id, "agent": start_event.get("agent")})
                continue
            completed = parse_ts(str(complete_event.get("completedAt")))
            if completed <= hour_start or started >= hour_end:
                continue
            count = complete_event.get("omissionCount")
            if not isinstance(count, int) or count < 0:
                raise ValueError(f"run {run_id} carries invalid omissionCount: {count!r}")
            ids = complete_event.get("omittedTaskIds") or []
            if not isinstance(ids, list):
                raise ValueError(f"run {run_id} carries non-list omittedTaskIds")
            # A completion emitted before schema v2 has no proof that the lane
            # hydrated any tasks. Treat that legacy/missing field as zero so an
            # old vacuous pass cannot admit a post-change measurement hour.
            hydrated_count = complete_event.get("hydratedTaskCount", 0)
            if not isinstance(hydrated_count, int) or hydrated_count < 0:
                raise ValueError(
                    f"run {run_id} carries invalid hydratedTaskCount: {hydrated_count!r}"
                )
            omitted_ids.update(str(task_id) for task_id in ids)
            covered_run_ids.add(run_id)
            completed_rows.append({
                "runId": run_id,
                "agent": complete_event.get("agent"),
                "hydratedTaskCount": hydrated_count,
                "omissionCount": count,
            })

        max_count = max((row["omissionCount"] for row in completed_rows), default=None)
        non_vacuous_rows = [row for row in completed_rows if row["hydratedTaskCount"] > 0]
        max_hydrated_count = max(
            (row["hydratedTaskCount"] for row in completed_rows), default=None
        )
        admissible = bool(non_vacuous_rows) and not incomplete_rows and max_count == 0
        if not completed_rows:
            reasons.append(f"{fmt_ts(hour_start)} has no completed projection pass")
        elif not non_vacuous_rows:
            reasons.append(
                f"{fmt_ts(hour_start)} has no completed projection pass with a "
                "non-zero hydrated task count"
            )
        if incomplete_rows:
            reasons.append(f"{fmt_ts(hour_start)} has {len(incomplete_rows)} incomplete projection pass(es)")
        if max_count not in (None, 0):
            reasons.append(f"{fmt_ts(hour_start)} has max omission count {max_count}")
        buckets.append({
            "from": fmt_ts(hour_start),
            "to": fmt_ts(hour_end),
            "admissible": admissible,
            "completedRuns": len(completed_rows),
            "nonVacuousRuns": len(non_vacuous_rows),
            "incompleteRuns": incomplete_rows,
            "maxHydratedTaskCount": max_hydrated_count,
            "maxOmissionCount": max_count,
            "omittedTaskIds": sorted(omitted_ids),
            "agents": sorted({str(row["agent"]) for row in completed_rows if row.get("agent")}),
        })

    total_omissions = sum(
        int(completes[run_id].get("omissionCount", 0)) for run_id in covered_run_ids
    )
    return {
        "schemaVersion": 2,
        "window": {"from": fmt_ts(start), "to": fmt_ts(end)},
        "ledger": str(DEFAULT_LEDGER),
        "admissible": not reasons,
        "reasons": reasons,
        "hours": buckets,
        "completedRunCount": len(covered_run_ids),
        "omissionCountTotal": total_omissions,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--from", dest="from_ts", required=True)
    parser.add_argument("--to", dest="to_ts", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument(
        "--ledger",
        default=os.getenv("TASKS_QUEUE_PROJECTION_LEDGER") or str(DEFAULT_LEDGER),
    )
    args = parser.parse_args()
    ledger = Path(args.ledger).expanduser()
    try:
        artifact = build_artifact(load_events(ledger), parse_ts(args.from_ts), parse_ts(args.to_ts))
        artifact["ledger"] = str(ledger)
    except Exception as exc:  # noqa: BLE001
        reason = f"projection ledger could not be evaluated: {exc}"
        artifact = {
            "schemaVersion": 2,
            "window": {"from": args.from_ts, "to": args.to_ts},
            "ledger": str(ledger),
            "admissible": False,
            "reasons": [reason],
            "hours": [],
            "completedRunCount": 0,
            "omissionCountTotal": None,
            "evaluationError": True,
        }
        Path(args.out).write_text(json.dumps(artifact, indent=2) + "\n", encoding="utf-8")
        print(f"REFUSING: {reason}", file=sys.stderr)
        return 1
    Path(args.out).write_text(json.dumps(artifact, indent=2) + "\n", encoding="utf-8")
    if not artifact["admissible"]:
        print("REFUSING: projection measurement window is inadmissible", file=sys.stderr)
        for reason in artifact["reasons"]:
            print(f"  - {reason}", file=sys.stderr)
        return 1
    print(json.dumps({
        "admissible": True,
        "completedRunCount": artifact["completedRunCount"],
        "omissionCountTotal": artifact["omissionCountTotal"],
        "hours": len(artifact["hours"]),
        "out": args.out,
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
