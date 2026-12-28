"""Deterministic operator-queue summary over the unified incident registry.

Heartbeat used to hand-count the incident queue each pass, reading only Quinn's
own state file. That under-reported the real queue (every Lox-owned incident was
invisible) and let a CRITICAL disk incident sit unescalated for days. Counting is
now a library call, not a reading habit, so the numbers in a heartbeat cannot
drift from the registry again.

Usage::

    python3 -m agents.lib.incident_queue            # heartbeat-ready text lines
    python3 -m agents.lib.incident_queue --json     # full structured queue

The text output is exactly what workspace ``HEARTBEAT.md`` asks for:

    Incident queue: 16 actionable, 12 monitored.
    15 incident(s) require Tom action.
    🔴 Top Tom unblock: <what it is and what Tom has to do>
    1 agent-owned incident(s) remain actionable.

If a state file exists but cannot be read or parsed, the queue is not a verified
snapshot. A registry that fails to load yields no records exactly as a registry
with no incidents does, so a read failure would otherwise render as a clean
zero. When that happens the queue says so explicitly and marks itself
UNVERIFIED, while still reporting the counts it did compute and the top
unblock it did find:

    Incident queue: 1 actionable, 0 monitored — UNVERIFIED.
    1 incident(s) require Tom action.
    🔴 Top Tom unblock: disk-critical (lox) — Disk usage 97 percent
    ⚠️ 1 state file(s) could not be read, so these counts exclude whatever is in them:
       brain/state/quinn-ops-state.json — OSError: [Errno 11] Resource deadlock avoided
       Materialise the file and re-run (macOS/iCloud): brctl download <path>

The CLI exits non-zero (3) on an unverified snapshot.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

if __package__ in (None, ""):  # pragma: no cover - direct `python3 incident_queue.py`
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))
    from agents.lib.incident_state import (  # type: ignore[no-redef]
        REPORTABLE_MAX_AGE_HOURS,
        needs_tom,
        partition_incidents,
        read_registry,
        reportable_incidents,
        select_needs_tom,
    )
else:
    from .incident_state import (
        REPORTABLE_MAX_AGE_HOURS,
        needs_tom,
        partition_incidents,
        read_registry,
        reportable_incidents,
        select_needs_tom,
    )

SEVERITY_ORDER = {"critical": 0, "high": 1, "medium": 2, "low": 3}
SEVERITY_EMOJI = {"critical": "🔴", "high": "🟠", "medium": "🟡", "low": "🔵"}

__all__ = [
    "SEVERITY_EMOJI",
    "SEVERITY_ORDER",
    "build_queue",
    "render_text",
    "main",
]


def _sort_key(inc: dict) -> tuple:
    """Severity first (critical → low), then oldest first."""
    return (
        SEVERITY_ORDER.get(inc.get("severity"), len(SEVERITY_ORDER)),
        inc.get("firstSeen") or "",
        inc.get("key") or inc.get("_slug") or "",
    )


def _first_line(value: object) -> str:
    """First line of ``value``, or "" — never raises on empty/blank input.

    The incident schema only requires ``owner`` and ``status``, so a record with
    no ``title``/``lastAction``/``trigger`` is legal and indexes to nothing.
    """
    lines = str(value or "").splitlines()
    return lines[0].strip() if lines else ""


def _identity(inc: dict) -> str:
    for field in ("key", "_slug", "slug", "id"):
        value = inc.get(field)
        if isinstance(value, str) and value:
            return value
    return _first_line(inc.get("title") or inc.get("lastAction"))[:80] or "untitled incident"


def _describe(inc: dict) -> str:
    """One line saying what the incident is and what is being asked for."""
    trigger = inc.get("trigger")
    title = inc.get("title")
    if not title:
        title = _first_line(inc.get("lastAction") or trigger)
    parts = [f"{_identity(inc)} ({inc.get('owner', '?')})"]
    if title:
        parts.append(title)
    details = inc.get("details")
    if isinstance(details, dict):
        options = details.get("fix_options_ranked")
        if isinstance(options, list) and options and isinstance(options[0], dict):
            summary = options[0].get("summary")
            if summary:
                parts.append(f"→ {summary}")
    return " — ".join(parts)


def _merge_failures(
    primary: list[dict] | None, extra: list[dict] | None
) -> list[dict]:
    """Union two failure lists, de-duplicated on (path, error).

    A caller-supplied failure must never be dropped: silently ignoring one
    would turn a known-unreadable registry back into a verified clean zero.
    """
    merged: list[dict] = []
    seen: set[tuple] = set()
    for failure in list(primary or []) + list(extra or []):
        if not isinstance(failure, dict):
            continue
        key = (failure.get("path"), failure.get("error"))
        if key in seen:
            continue
        seen.add(key)
        merged.append(dict(failure))
    return merged


def build_queue(
    incidents: list[dict] | None = None,
    *,
    workspace: Path | str | None = None,
    now: datetime | None = None,
    read_failures: list[dict] | None = None,
) -> dict[str, Any]:
    """Build the reportable queue split into actionable vs monitored findings.

    ``actionable`` is the needs-Tom rule over the fresh set (``needsTom`` true
    OR severity high/critical); everything else fresh is ``monitored``.
    ``reportable`` stays "fresh only", so every existing count keeps its
    current meaning.

    The stale set — entries past the 72 h freshness window — is published
    separately rather than folded in: ``counts.stale`` / ``counts.staleByOwner``
    / ``counts.needsTomStale`` and the ``stale`` / ``staleNeedsTom`` lists.
    They are not counted as reportable, but they are never invisible: a stale
    finding that still needs Tom is rendered with its slug and severity.

    ``readFailures`` lists the state files that exist but could not be read or
    parsed, and ``verified`` is False whenever that list is non-empty. A file
    that could not be read is not a file with no incidents, so a zero produced
    alongside a read failure is a false zero and must never be reported as a
    clean queue.

    The records and the failures come from a single pass over the filesystem
    (``read_registry``), so the counts can never disagree with the failure list
    — iCloud can materialise a file between two separate reads.

    ``read_failures`` supplied by a caller is always merged into the result,
    whether or not ``incidents`` is also supplied. It is never discarded: a
    caller that already knows a file could not be read must not be able to
    produce a verified clean zero by omitting ``incidents``. When the caller
    passes both, the supplied failures are taken verbatim; when it passes only
    failures, the registry's own failures are merged with them.
    """
    if incidents is not None:
        failures = list(read_failures or [])
        records = incidents
    else:
        registry = read_registry(Path(workspace) if workspace else None)
        failures = _merge_failures(registry.failures, read_failures)
        records = registry.records
    partition = partition_incidents(records, now=now)
    fresh = partition["fresh"]
    stale = partition["stale"]
    actionable = sorted(select_needs_tom(fresh), key=_sort_key)
    actionable_ids = {id(inc) for inc in actionable}
    monitored = [inc for inc in fresh if id(inc) not in actionable_ids]
    owners: dict[str, int] = {}
    for inc in fresh:
        owner = inc.get("owner") or "unknown"
        owners[owner] = owners.get(owner, 0) + 1
    stale_owners: dict[str, int] = {}
    for inc in stale:
        owner = inc.get("owner") or "unknown"
        stale_owners[owner] = stale_owners.get(owner, 0) + 1
    stale_needs_tom = sorted(select_needs_tom(stale), key=_sort_key)
    return {
        "generatedAt": (now or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat(),
        "verified": not failures,
        "readFailures": failures,
        "counts": {
            "reportable": len(fresh),
            "actionable": len(actionable),
            "monitored": len(monitored),
            "byOwner": dict(sorted(owners.items())),
            # The set the 72 h freshness window used to drop in silence.
            "stale": len(stale),
            "staleByOwner": dict(sorted(stale_owners.items())),
            "needsTomStale": len(stale_needs_tom),
        },
        "actionable": [
            {
                "identity": _identity(inc),
                "severity": inc.get("severity"),
                "owner": inc.get("owner"),
                "needsTom": bool(inc.get("needsTom")),
                "escalatedAt": inc.get("escalatedAt"),
                "firstSeen": inc.get("firstSeen"),
                "lastCheckedAt": inc.get("lastCheckedAt"),
                "summary": _describe(inc),
            }
            for inc in actionable
        ],
        "monitored": [
            {
                "identity": _identity(inc),
                "severity": inc.get("severity"),
                "owner": inc.get("owner"),
                "lastCheckedAt": inc.get("lastCheckedAt"),
                "summary": _describe(inc),
            }
            for inc in sorted(monitored, key=_sort_key)
        ],
        "stale": [
            {
                "identity": _identity(inc),
                "severity": inc.get("severity"),
                "owner": inc.get("owner"),
                "needsTom": bool(inc.get("needsTom")),
                "lastCheckedAt": inc.get("lastCheckedAt"),
                "staleSince": inc.get("staleSince"),
                "summary": _describe(inc),
            }
            for inc in sorted(stale, key=_sort_key)
        ],
        "staleNeedsTom": [
            {
                "identity": _identity(inc),
                "severity": inc.get("severity"),
                "owner": inc.get("owner"),
                "needsTom": bool(inc.get("needsTom")),
                "escalatedAt": inc.get("escalatedAt"),
                "firstSeen": inc.get("firstSeen"),
                "lastCheckedAt": inc.get("lastCheckedAt"),
                "staleSince": inc.get("staleSince"),
                "summary": _describe(inc),
            }
            for inc in stale_needs_tom
        ],
    }


def render_text(queue: dict[str, Any], *, verbose: bool = False) -> str:
    """Render the heartbeat queue summary lines.

    An unverified registry is an *addition* to the summary, not a replacement
    for it: the records that did load still get their counts, any Tom-action
    line, and their relevant top unblock. Dropping those lines when one file
    failed to read would hide the very incident the queue exists to surface —
    a partially-readable registry must never silently swallow the top unblock.
    """
    counts = queue["counts"]
    actionable = counts["actionable"]
    monitored = counts["monitored"]
    failures = queue.get("readFailures") or []
    unverified = bool(failures)

    if not unverified and counts["reportable"] == 0 and not counts.get("stale", 0):
        return "No active incident findings."

    stale_count = counts.get("stale", 0)
    needs_tom_stale = counts.get("needsTomStale", 0)
    # A queue with nothing fresh can still hold a stale finding that needs
    # Tom. "No active incident findings." would be a false zero there, so the
    # early return is only safe when there is nothing stale either.
    stale_suffix = ""
    if stale_count:
        stale_suffix = f", {stale_count} stale ({needs_tom_stale} need Tom)"

    if unverified:
        lines = [
            f"Incident queue: {actionable} actionable, {monitored} monitored"
            f"{stale_suffix} — UNVERIFIED."
        ]
    else:
        lines = [
            f"Incident queue: {actionable} actionable, {monitored} monitored{stale_suffix}."
        ]

    tom_actionable = [entry for entry in queue["actionable"] if entry.get("needsTom")]
    agent_actionable = [entry for entry in queue["actionable"] if not entry.get("needsTom")]
    if tom_actionable:
        lines.append(f"{len(tom_actionable)} incident(s) require Tom action.")
        top = tom_actionable[0]
        emoji = SEVERITY_EMOJI.get(top.get("severity"), "🔵")
        lines.append(f"{emoji} Top Tom unblock: {top['summary']}")
    if agent_actionable:
        lines.append(f"{len(agent_actionable)} agent-owned incident(s) remain actionable.")
        if not tom_actionable:
            top = agent_actionable[0]
            emoji = SEVERITY_EMOJI.get(top.get("severity"), "🔵")
            lines.append(f"{emoji} Top agent unblock: {top['summary']}")
    if stale_count:
        lines.append(
            f"⚠ {stale_count} stale incident(s) past the "
            f"{REPORTABLE_MAX_AGE_HOURS}h freshness window."
        )
    if needs_tom_stale:
        lines.append(
            f"⚠ {needs_tom_stale} stale incident(s) still need Tom action "
            f"(not checked in >{REPORTABLE_MAX_AGE_HOURS}h):"
        )
        for entry in queue.get("staleNeedsTom", []):
            lines.append(
                f"  - {entry['identity']} [{entry.get('severity')}] "
                f"last checked {entry.get('lastCheckedAt')}"
            )
    if verbose:
        for entry in queue["actionable"]:
            lines.append(
                f"  [{entry.get('severity')}] {entry['identity']}"
                f" — escalatedAt={entry.get('escalatedAt') or 'never'}"
            )
    if unverified:
        lines.append(
            f"⚠️ {len(failures)} state file(s) could not be read, so these counts exclude "
            "whatever is in them:"
        )
        for failure in failures:
            lines.append(f"   {failure.get('path')} — {failure.get('error')}")
        lines.append(
            "   Materialise the file and re-run (macOS/iCloud): brctl download <path>"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=_first_line(__doc__))
    parser.add_argument("--workspace", default=None, help="workspace root holding brain/state/")
    parser.add_argument("--json", action="store_true", help="emit the structured queue")
    parser.add_argument("--verbose", action="store_true", help="list every actionable entry")
    args = parser.parse_args(argv)

    queue = build_queue(workspace=args.workspace)
    if args.json:
        print(json.dumps(queue, indent=2))
    else:
        print(render_text(queue, verbose=args.verbose))
    if queue.get("readFailures"):
        print(
            "incident_queue: one or more state files could not be read; the queue is "
            "not a verified snapshot.",
            file=sys.stderr,
        )
        return 3
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
