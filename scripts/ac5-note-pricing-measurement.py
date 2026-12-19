#!/usr/bin/env python3
"""Measure the compact workflow projection's APPROVAL-NOTE overhead.

This is the sibling of `scripts/ac5-tdref-prose-measurement.py`. That script
prices the `techDesignRef` carrier; this one prices the SECOND free-text
carrier the compact payload carries -- the `note` field on every approval.

The population is identical to the prose script's: the union of the queue
reader's task set and the pending-approval scanner's task set, over ACTIVE
tasks. Reusing the same population is what makes the two measurements
comparable, so the doc can quote one aggregate ratio instead of two.

Why the two byte counts differ, and why BOTH are reported
--------------------------------------------------------
`noteTextBytes` is the summed length of the note STRINGS. `nulledProjectionBytes`
is the measured size of the payload with every non-null note replaced by
`null`. Those are not the same number: nulling a note also removes the JSON
quoting and escaping around it. The difference is small but it is the
difference between "this share of the compact bytes is note text" and "this
share of the compact bytes disappears if the notes are nulled" -- two
different claims that a reader must not be left to conflate.

The payload is re-serialised with the server's own compact separators, and
the script asserts that the re-serialisation is BYTE-IDENTICAL to the bytes
the server sent before it reports any derived size. A nulled payload is
therefore measured, not estimated.

The note TEXT is never written to the artefact: only byte counts and counts
are. The artefact is committed to the repository and must not carry task
comment prose.

Usage:

    python3 scripts/ac5-note-pricing-measurement.py --out evidence.json
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import statistics
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from typing import Any

CHECKOUT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(CHECKOUT))

from agents.lib.tasks_api_auth import auth_headers  # noqa: E402

SCRIPTS = CHECKOUT / "agents/skills/ops/tasks-api/scripts"


def _load(name: str, path: pathlib.Path):
    import importlib.util

    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


scanner_mod = _load("pending_tech_design_approvals", SCRIPTS / "pending_tech_design_approvals.py")
queue_mod = _load("agent_task_queue", SCRIPTS / "agent_task_queue.py")

BASE = os.environ.get(
    "TASKS_API_BASE_URL", "https://tasks-api.sindustries.co.nz/api/v1"
).rstrip("/")

# The per-agent credential; `None` makes the shared auth helper detect the
# running agent from the environment.
AGENT: str | None = None

# The server serialises the projection with compact separators and no ASCII
# escaping. The script PROVES this per task by re-serialising the body it
# received and comparing bytes; it is not assumed.
SEPARATORS = (",", ":")

RULE = (
    "approval notes are the `note` field of each entry in the projection's "
    "`approvals` array; noteTextBytes sums the note strings' lengths; "
    "nulledProjectionBytes is the measured size of the payload with every "
    "non-null note replaced by null, re-serialised with the server's own "
    "compact separators (the re-serialisation is asserted byte-identical to "
    "the received bytes before any derived size is reported)"
)


def api_get(path: str, tries: int = 4) -> tuple[dict | None, bytes, int]:
    """GET one API path, returning (parsed body, RAW bytes, status).

    The raw bytes are returned, not just their length: the script compares the
    re-serialisation against them byte-for-byte, which is the proof that a
    derived size is measured rather than estimated.
    """
    url = f"{BASE}{path}"
    delay = 2.0
    for attempt in range(tries):
        req = urllib.request.Request(url, headers=auth_headers(AGENT))
        try:
            # The shared readers bypass the ambient proxy explicitly; do the
            # same here so a proxied call cannot look like a 502 from prod.
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(req, timeout=60) as resp:
                raw = resp.read()
                return json.loads(raw.decode("utf-8")), raw, resp.status
        except urllib.error.HTTPError as err:
            if err.code in (429, 500, 502, 503, 504) and attempt + 1 < tries:
                retry_after = err.headers.get("Retry-After")
                time.sleep(float(retry_after) if retry_after else delay)
                delay = min(delay * 2, 30)
                continue
            return None, b"", err.code
        except Exception:
            if attempt + 1 < tries:
                time.sleep(delay)
                delay = min(delay * 2, 30)
                continue
            return None, b"", 0
    return None, b"", 0


def _serialise(body: dict) -> bytes:
    return json.dumps(body, separators=SEPARATORS, ensure_ascii=False).encode("utf-8")


def measure(task_id: str) -> dict[str, Any]:
    detail, detail_raw, detail_status = api_get(f"/tasks/{task_id}")
    proj, proj_raw, proj_status = api_get(f"/tasks/{task_id}/workflow-projection")
    detail_bytes = len(detail_raw)
    proj_bytes = len(proj_raw)
    out: dict[str, Any] = {
        "id": task_id,
        "short": task_id[:8],
        "detailStatus": detail_status,
        "projectionStatus": proj_status,
    }
    if detail is None or proj is None:
        out["error"] = "fetch failed"
        return out

    d = detail.get("data") or {}
    p = proj.get("data") or {}

    # The payload's own tech-design carrier, priced by the sibling script.
    # It is read here only to separate the two carriers, so the doc can state
    # which population a count belongs to.
    ref = p.get("techDesignRef") or ""
    ref_prose_bytes = 0
    if ref:
        import re

        match = re.search(r"https?://\S+", ref)
        if match:
            url = match.group(0).rstrip(".,);")
            ref_prose_bytes = len(ref.replace(url, "", 1).strip().encode("utf-8"))
        else:
            ref_prose_bytes = len(ref.strip().encode("utf-8"))

    approvals = p.get("approvals") or []
    note_text_bytes = 0
    note_text_chars = 0
    note_count = 0
    for approval in approvals:
        note = approval.get("note")
        if note is None:
            continue
        note_count += 1
        # BYTES, not characters: the note text carries non-ASCII (em dashes and
        # the like), and a character count would understate the payload the
        # server actually sends. The two are reported separately so the
        # difference is visible rather than hidden.
        note_text_bytes += len(note.encode("utf-8"))
        note_text_chars += len(note)

    # Measure the nulled payload by RE-SERIALISING, and prove first that the
    # re-serialisation reproduces the bytes the server sent.
    reserialised = _serialise(proj)
    byte_identical = reserialised == proj_raw
    nulled = json.loads(json.dumps(proj))
    for approval in (nulled.get("data") or {}).get("approvals") or []:
        if approval.get("note") is not None:
            approval["note"] = None
    nulled_bytes = len(_serialise(nulled))

    out.update(
        {
            "status": d.get("status"),
            "taskType": d.get("taskType"),
            "detailBytes": detail_bytes,
            "projBytes": proj_bytes,
            "noteCount": note_count,
            "noteTextBytes": note_text_bytes,
            "noteTextChars": note_text_chars,
            "nulledProjectionBytes": nulled_bytes,
            "noteRemovedBytes": proj_bytes - nulled_bytes,
            "refProseBytes": ref_prose_bytes,
            "hasRef": bool(ref),
            "hasTechDesign": p.get("hasTechDesign"),
            "ratio": round(detail_bytes / max(proj_bytes, 1), 2),
            "ratioIfNotesNulled": round(detail_bytes / max(nulled_bytes, 1), 2),
            "noteShareOfProjectionBytes": round(note_text_bytes / max(proj_bytes, 1), 4),
            "noteRemovedShareOfProjectionBytes": round(
                (proj_bytes - nulled_bytes) / max(proj_bytes, 1), 4
            ),
            "serialisationByteIdentical": byte_identical,
        }
    )
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", help="write the artefact JSON here")
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument(
        "--agent",
        default=None,
        help="per-agent Tasks API credential; omit to detect the running agent",
    )
    parser.add_argument(
        "--assignee",
        default="Rowan",
        help="queue lane whose task set is unioned into the population",
    )
    args = parser.parse_args()

    global AGENT
    AGENT = args.agent

    server_version = None
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open("https://tasks-api.sindustries.co.nz/health", timeout=30) as resp:
            server_version = (json.loads(resp.read().decode("utf-8")) or {}).get("version")
    except Exception:
        server_version = None

    queue_ids = {t["id"] for t in queue_mod.fetch_agent_tasks(args.assignee)}
    scanner_ids = {
        t["id"]
        for t in scanner_mod.list_tasks(BASE, list(scanner_mod.ACTIVE_STATUSES))
        if scanner_mod.needs_tech_design_review(t)
    }
    ids = sorted(queue_ids | scanner_ids)
    print(
        f"queue set: {len(queue_ids)}  scanner set: {len(scanner_ids)}  union: {len(ids)}",
        file=sys.stderr,
    )

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        rows = list(pool.map(measure, ids))

    errors = [r for r in rows if r.get("error")]
    rows = [r for r in rows if not r.get("error")]

    # Every derived size rests on the re-serialisation reproducing the server's
    # bytes. If it does not, the nulled size is not measurable and the script
    # must fail loudly rather than publish a number it cannot defend.
    mismatched = [r["short"] for r in rows if not r.get("serialisationByteIdentical")]
    if mismatched:
        print(
            "FATAL: re-serialisation is not byte-identical for: "
            + ", ".join(mismatched[:10])
            + (" ..." if len(mismatched) > 10 else ""),
            file=sys.stderr,
        )
        return 1

    total_detail = sum(r["detailBytes"] for r in rows)
    total_proj = sum(r["projBytes"] for r in rows)
    total_note_text = sum(r["noteTextBytes"] for r in rows)
    total_note_removed = sum(r["noteRemovedBytes"] for r in rows)
    total_nulled = sum(r["nulledProjectionBytes"] for r in rows)

    below = [r for r in rows if r["ratio"] < 10]
    over = [r for r in rows if r["ratio"] >= 10]

    # Two populations, kept apart on purpose. They are NOT interchangeable.
    #
    #   neitherCarrier: the task has NO techDesignRef field at all AND no
    #     approval note. This is the population "carries neither free-text
    #     carrier".
    #   noFreeTextProse: the task has no free-text prose in EITHER carrier. A
    #     URL-only techDesignRef is a pointer, not prose, so such a task
    #     belongs here. This population is STRICTLY LARGER.
    neither_carrier = [r for r in rows if not r["hasRef"] and r["noteTextBytes"] == 0]
    no_free_text_prose = [r for r in rows if r["refProseBytes"] == 0 and r["noteTextBytes"] == 0]

    below_note_carriers = [r for r in below if r["noteTextBytes"] > 0]
    over_note_carriers = [r for r in over if r["noteTextBytes"] > 0]
    over_without_notes = [r for r in over if r["noteTextBytes"] == 0]

    below_ratios = sorted(r["ratio"] for r in below)

    # The population the method document actually quotes: the BELOW-BAR tasks
    # that carry no free-text prose in either carrier. Its ratio range and
    # median are the document's "1.15x-6.54x, median 1.48x" claim, so they are
    # measured over this set and not over all below-bar tasks.
    below_no_prose = [r for r in below if r["refProseBytes"] == 0 and r["noteTextBytes"] == 0]
    below_no_prose_ratios = sorted(r["ratio"] for r in below_no_prose)
    below_neither_carrier = [
        r for r in below if not r["hasRef"] and r["noteTextBytes"] == 0
    ]

    summary = {
        "measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "serverVersion": server_version,
        "population": "union of the queue lane's task set and the pending-approval scanner's task set",
        "rule": RULE,
        "tasks": len(rows),
        "fetchErrors": len(errors),
        "serialisationByteIdenticalForAllTasks": True,
        "totalDetailBytes": total_detail,
        "totalProjectionBytes": total_proj,
        "totalNulledProjectionBytes": total_nulled,
        "totalNoteTextBytes": total_note_text,
        "totalNoteRemovedBytes": total_note_removed,
        "noteTextShareOfProjectionBytes": round(total_note_text / max(total_proj, 1), 4),
        "noteRemovedShareOfProjectionBytes": round(total_note_removed / max(total_proj, 1), 4),
        "aggregateRatio": round(total_detail / max(total_proj, 1), 2),
        "aggregateRatioIfNotesNulled": round(total_detail / max(total_nulled, 1), 2),
        "tasksAtOrAbove10x": len(over),
        "tasksAtOrAbove10xIfNotesNulled": len([r for r in rows if r["ratioIfNotesNulled"] >= 10]),
        "tasksBelowBar": len(below),
        "belowBarNoteCarriers": len(below_note_carriers),
        "belowBarNoteTextBytes": sum(r["noteTextBytes"] for r in below_note_carriers),
        "overBarNoteCarriers": len(over_note_carriers),
        "overBarNoteTextBytes": sum(r["noteTextBytes"] for r in over_note_carriers),
        "overBarTasksWithoutNotes": len(over_without_notes),
        "overBarTasksWithoutNotesIds": [r["short"] for r in over_without_notes],
        "neitherCarrierCount": len(neither_carrier),
        "noFreeTextProseCount": len(no_free_text_prose),
        "noFreeTextProseNotNeitherCarrier": sorted(
            r["short"] for r in no_free_text_prose if r["hasRef"]
        ),
        "belowBarNeitherCarrierCount": len(below_neither_carrier),
        "belowBarNoFreeTextProseCount": len(below_no_prose),
        "belowBarNoFreeTextProseNotNeitherCarrier": sorted(
            r["short"] for r in below_no_prose if r["hasRef"]
        ),
        "belowBarRatioMin": below_ratios[0] if below_ratios else None,
        "belowBarRatioMax": below_ratios[-1] if below_ratios else None,
        "belowBarRatioMedian": round(statistics.median(below_ratios), 2)
        if below_ratios
        else None,
        "belowBarNoProseRatioMin": below_no_prose_ratios[0]
        if below_no_prose_ratios
        else None,
        "belowBarNoProseRatioMax": below_no_prose_ratios[-1]
        if below_no_prose_ratios
        else None,
        "belowBarNoProseRatioMedian": round(statistics.median(below_no_prose_ratios), 2)
        if below_no_prose_ratios
        else None,
    }

    rows.sort(key=lambda r: -r["detailBytes"])
    artefact = {"summary": summary, "rows": rows}
    if args.out:
        out_path = pathlib.Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(artefact, indent=2), encoding="utf-8")
        print(f"artefact: {out_path}", file=sys.stderr)

    print(json.dumps(summary, indent=2))
    print("\nrows (detail bytes desc):")
    for r in rows[:15]:
        print(
            f"  {r['short']} detail {r['detailBytes']:>7} proj {r['projBytes']:>6} "
            f"ratio {r['ratio']:>6}x | notes {r['noteCount']} text {r['noteTextBytes']:>6} "
            f"removed {r['noteRemovedBytes']:>6} | ref {str(r['hasRef']):<5} "
            f"refProse {r['refProseBytes']:>6}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
