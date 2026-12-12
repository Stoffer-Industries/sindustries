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
import fcntl
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

DEFAULT_LEDGER = Path.home() / ".openclaw" / "state" / "task-projection-runs.jsonl"

# A torn trailing write still carries the timestamp of the event it was
# writing, so the hour the tear belongs to can be recovered from the fragment.
TEAR_TIMESTAMP_RE = re.compile(r'"(?:startedAt|completedAt)":"([^"]+)"')


def parse_ts(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError(f"timestamp has no timezone: {value}")
    return parsed.astimezone(timezone.utc)


def fmt_ts(value: datetime) -> str:
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def hour_floor(value: datetime) -> datetime:
    return value.replace(minute=0, second=0, microsecond=0)


def read_ledger(path: Path) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Read the ledger, separating a torn trailing write from the clean events.

    The projection ledger is shared and append-only: a lane killed between its
    write and the newline leaves a partial last line. That partial line is
    EVIDENCE of a torn write, not a line to skip -- it is reported with the
    bytes it left behind, and the hour it belongs to is never counted as a
    clean hour. Every other malformed line stays a hard error.
    """
    if not path.exists():
        raise ValueError(f"projection ledger does not exist: {path}")
    raw = path.read_bytes()
    boundary = raw.rfind(b"\n")
    if boundary == -1:
        complete_lines: list[bytes] = []
        torn_bytes = raw
        torn_line_number = 1
    else:
        complete_lines = raw[: boundary + 1].split(b"\n")[:-1]
        torn_bytes = raw[boundary + 1 :]
        torn_line_number = len(complete_lines) + 1

    events: list[dict[str, Any]] = []
    for line_no, line in enumerate(complete_lines, 1):
        text = line.decode("utf-8", errors="replace")
        if not text.strip():
            continue
        try:
            event = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON on ledger line {line_no}: {exc}") from exc
        if not isinstance(event, dict):
            raise ValueError(f"ledger line {line_no} is not an object")
        events.append(event)

    torn: dict[str, Any] | None = None
    if torn_bytes.strip():
        fragment = torn_bytes.decode("utf-8", errors="replace")
        match = TEAR_TIMESTAMP_RE.search(fragment)
        torn = {
            "reason": "torn trailing write",
            "lineNumber": torn_line_number,
            "byteOffset": 0 if boundary == -1 else boundary + 1,
            "byteLength": len(torn_bytes),
            "fragment": fragment[:400],
            "recoveredTimestamp": match.group(1) if match else None,
        }
    return events, torn


def load_events(path: Path) -> list[dict[str, Any]]:
    """Read the clean events only; a torn trailing write is an error here."""
    events, torn = read_ledger(path)
    if torn is not None:
        raise ValueError(f"ledger ends with a torn trailing write: {torn['fragment'][:120]}")
    return events


def repair_torn_ledger(path: Path) -> dict[str, Any]:
    """Truncate a torn trailing write, keeping the torn bytes as evidence.

    The repair truncates the ledger back to its last complete line. The torn
    bytes are copied to a sibling backup first, so the evidence of the torn
    write stays on disk and the ledger is not permanently poisoned by it. The
    truncate happens under an exclusive lock and only after re-reading the
    tail, so a write that lands mid-repair is never cut away: every writer
    takes the same lock around its append, and the repair re-checks the file
    size after the backup write and refuses to truncate a ledger that grew.
    """
    if not path.exists():
        raise ValueError(f"projection ledger does not exist: {path}")
    with open(path, "r+b") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            current = handle.read()
            boundary = current.rfind(b"\n")
            tail = current[boundary + 1 :] if boundary != -1 else current
            if not tail.strip():
                return {
                    "repaired": False,
                    "ledger": str(path),
                    "reason": "ledger has no torn trailing write",
                }
            backup = path.with_name(
                path.name + ".torn-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + ".bak"
            )
            backup.write_bytes(current)
            if path.stat().st_size != len(current):
                return {
                    "repaired": False,
                    "ledger": str(path),
                    "backup": str(backup),
                    "reason": (
                        "ledger grew while the repair was running; a write landed "
                        "mid-repair, so the tail was left in place"
                    ),
                }
            handle.seek(0)
            handle.truncate(0 if boundary == -1 else boundary + 1)
            handle.flush()
            os.fsync(handle.fileno())
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    return {
        "repaired": True,
        "ledger": str(path),
        "backup": str(backup),
        "removedBytes": len(tail),
        "fragment": tail.decode("utf-8", errors="replace")[:400],
    }


def build_artifact(
    events: list[dict[str, Any]],
    start: datetime,
    end: datetime,
    torn: dict[str, Any] | None = None,
) -> dict[str, Any]:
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
    if torn is not None:
        recovered = torn.get("recoveredTimestamp")
        target: int | None = None
        if recovered:
            try:
                stamp = parse_ts(str(recovered))
            except ValueError:
                stamp = None
            if stamp is not None:
                for index in range(24):
                    hour_start = start + timedelta(hours=index)
                    if hour_start <= stamp < hour_start + timedelta(hours=1):
                        target = index
                        break
        if target is None:
            reasons.append(
                "ledger ends with a torn trailing write that cannot be attributed to an hour; "
                "repair the ledger and re-measure"
            )
        else:
            buckets[target]["admissible"] = False
            buckets[target]["tornWrite"] = True
            reasons.append(
                f"{fmt_ts(start + timedelta(hours=target))} has a torn trailing ledger write "
                "(partial line); repair the ledger and re-measure"
            )
    artifact = {
        "schemaVersion": 2,
        "window": {"from": fmt_ts(start), "to": fmt_ts(end)},
        "ledger": str(DEFAULT_LEDGER),
        "admissible": not reasons,
        "reasons": reasons,
        "hours": buckets,
        "completedRunCount": len(covered_run_ids),
        "omissionCountTotal": total_omissions,
    }
    if torn is not None:
        artifact["tornWrite"] = torn
    return artifact


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--from", dest="from_ts")
    parser.add_argument("--to", dest="to_ts")
    parser.add_argument("--out")
    parser.add_argument(
        "--ledger",
        default=os.getenv("TASKS_QUEUE_PROJECTION_LEDGER") or str(DEFAULT_LEDGER),
    )
    parser.add_argument(
        "--repair",
        action="store_true",
        help="truncate a torn trailing write; the torn bytes are backed up first",
    )
    args = parser.parse_args()
    ledger = Path(args.ledger).expanduser()
    if args.repair:
        try:
            result = repair_torn_ledger(ledger)
        except Exception as exc:  # noqa: BLE001
            print(f"REFUSING: projection ledger could not be repaired: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(result, indent=2))
        return 0
    if not (args.from_ts and args.to_ts and args.out):
        parser.error("--from, --to and --out are required unless --repair is used")
    try:
        events, torn = read_ledger(ledger)
        artifact = build_artifact(events, parse_ts(args.from_ts), parse_ts(args.to_ts), torn=torn)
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
