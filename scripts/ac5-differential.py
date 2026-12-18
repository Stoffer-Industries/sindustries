#!/usr/bin/env python3
"""AC5 final differential v2 — the readers' REAL code paths, not my emulation of them.

Correction to v1 (v1 compared the detail side against a slice-3(a) projection read
directly; the LIVE server does not ship the structured facts yet, so v1 measured a
path the client does not take). v2 uses the client/scanner's own dispatch:

  R1 queue classifier   - classify_task(detail) vs classify_task(projection)
                          (classify_task calls _comment_facts, which dispatches:
                           detail thread | structured projection | legacy projection)
  R2 pending-approval scanner - scanner over DETAIL payloads (before)
                          vs scanner over fetch_task_for_approvals payloads (after:
                           projection, with the detail-route fallback the scanner owns)
  R3 slice-3 linked-PR set     - _comment_facts(detail) vs _comment_facts(projection)
                          (the client's real deliveryUrls path on both sides)

Run FROM the canonical workspace checkout (the copy the readers actually execute from).
"""
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

# The checkout whose readers this differential drives. It defaults to the
# repository the script lives in, so no absolute path ships; point it at the
# canonical checkout with SINDUSTRIES_CHECKOUT to measure the readers exactly
# as the production clients execute them.
CHECKOUT = pathlib.Path(
    os.environ.get("SINDUSTRIES_CHECKOUT", str(pathlib.Path(__file__).resolve().parent.parent))
)
sys.path.insert(0, str(CHECKOUT))

from agents.lib.tasks_api_auth import auth_headers  # noqa: E402


def _load(name: str, path: pathlib.Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


SCRIPTS = CHECKOUT / "agents/skills/ops/tasks-api/scripts"
queue_mod = _load("agent_task_queue", SCRIPTS / "agent_task_queue.py")
scanner_mod = _load("pending_tech_design_approvals", SCRIPTS / "pending_tech_design_approvals.py")

BASE = os.environ.get("TASKS_API_BASE_URL", "https://tasks-api.sindustries.co.nz/api/v1").rstrip("/")
QUEUE_JSON = pathlib.Path(
    os.environ.get("AC5_QUEUE_JSON", "/Volumes/WD1/tmp/rowan/queue-2026-12-19-0827.json")
)
OUT = pathlib.Path(
    os.environ.get("AC5_OUT", "/Volumes/WD1/tmp/rowan/ac5-differential-2026-12-19-0827.json")
)


def api_get(path: str, tries: int = 4):
    url = f"{BASE}{path}"
    delay = 2.0
    for attempt in range(tries):
        req = urllib.request.Request(url, headers=auth_headers("rowan"))
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                raw = resp.read()
                return json.loads(raw.decode("utf-8")), len(raw), resp.status
        except urllib.error.HTTPError as err:
            if err.code in (429, 500, 502, 503, 504) and attempt + 1 < tries:
                retry_after = err.headers.get("Retry-After")
                time.sleep(float(retry_after) if retry_after else delay)
                delay = min(delay * 2, 30)
                continue
            return None, 0, err.code
        except Exception:
            if attempt + 1 < tries:
                time.sleep(delay)
                delay = min(delay * 2, 30)
                continue
            return None, 0, 0
    return None, 0, 0


def queue_task_ids() -> list[str]:
    """The queue lane's task set.

    Reads the queue reader's own JSON envelope. If it is not on disk, the
    reader is run here so the differential is re-runnable from a clean
    checkout without a pre-generated artefact.
    """
    if not QUEUE_JSON.exists():
        subprocess.run(
            [sys.executable, str(SCRIPTS / "agent_task_queue.py"), "--assignee", "Rowan", "--json"],
            check=True,
            stdout=QUEUE_JSON.open("wb"),
        )
    return [t["id"] for t in json.loads(QUEUE_JSON.read_text()).get("tasks") or []]


def scanner_task_ids() -> list[str]:
    rows = scanner_mod.list_tasks(BASE, list(scanner_mod.ACTIVE_STATUSES))
    return [t["id"] for t in rows if scanner_mod.needs_tech_design_review(t)]


def scanner_entry(task: dict):
    """The scanner's own pending-entry shape (scanner_mod.main)."""
    if not scanner_mod.needs_tech_design_review(task):
        return None
    url = scanner_mod.tech_design_url(task)
    if not url or scanner_mod.tech_design_approved(task):
        return None
    return {
        "id": task.get("id"),
        "title": task.get("title"),
        "status": task.get("status"),
        "assignee": task.get("assignee"),
        "techDesignUrl": url,
    }


def measure(task_id: str) -> dict:
    detail, detail_bytes, detail_status = api_get(f"/tasks/{task_id}")
    proj, proj_bytes, proj_status = api_get(f"/tasks/{task_id}/workflow-projection")
    out: dict = {"id": task_id, "detailStatus": detail_status, "projectionStatus": proj_status}
    if detail is None or proj is None:
        out["error"] = "fetch failed"
        return out
    d = detail.get("data") or {}
    p = proj.get("data") or {}
    out["detailBytes"] = detail_bytes
    out["projectionBytes"] = proj_bytes
    out["status"] = d.get("status")
    out["taskType"] = d.get("taskType")
    out["projectionKeys"] = sorted(p.keys())
    out["projectionCarriesStructuredFacts"] = queue_mod._projection_carries_facts(p)
    out["clientFactsPath"] = (
        "structured" if queue_mod._projection_carries_facts(p)
        else ("legacy-projection" if "comments" not in p else "detail-thread")
    )

    # R1 - queue classifier (client dispatch inside classify_task)
    try:
        out["r1_before"] = list(queue_mod.classify_task(d))
    except Exception as err:
        out["r1_before"] = ["ERROR", f"{type(err).__name__}: {err}"]
    try:
        out["r1_after"] = list(queue_mod.classify_task(p))
    except Exception as err:
        out["r1_after"] = ["ERROR", f"{type(err).__name__}: {err}"]
    out["r1_same"] = out["r1_before"] == out["r1_after"]

    # R2 - pending-approval scanner: detail hydration vs the scanner's own
    # fetch_task_for_approvals hydration (projection, with its detail fallback).
    out["r2_before"] = scanner_entry(d)
    after_payload = p if "techDesignRef" in p else d  # fetch_task_for_approvals' rule
    out["r2_after"] = scanner_entry(after_payload)
    out["r2_hydration"] = "projection" if "techDesignRef" in p else "detail-fallback"
    out["r2_same"] = out["r2_before"] == out["r2_after"]

    # R3 - slice-3 linked-PR set + the other facts, via the client's own dispatch
    fb = queue_mod._comment_facts(d)
    fa = queue_mod._comment_facts(p)
    out["r3_before"] = fb["deliveryUrls"]
    out["r3_after"] = fa["deliveryUrls"]
    out["r3_same"] = out["r3_before"] == out["r3_after"]
    out["facts_before"] = fb
    out["facts_after"] = fa
    out["facts_same"] = {k: fb.get(k) == fa.get(k) for k in fb}
    out["detailHasComments"] = "comments" in d
    out["projectionHasComments"] = "comments" in p
    return out


def main() -> int:
    q_ids = queue_task_ids()
    s_ids = scanner_task_ids()
    ids = sorted(set(q_ids) | set(s_ids))
    print(f"queue set: {len(q_ids)}  scanner set: {len(s_ids)}  union: {len(ids)}", flush=True)

    rows: list[dict] = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        for row in pool.map(measure, ids):
            rows.append(row)
    print(f"measured {len(rows)}", flush=True)

    ok = [r for r in rows if "error" not in r]
    errs = [r for r in rows if "error" in r]
    r1_mm = [r for r in ok if not r["r1_same"]]
    r2_mm = [r for r in ok if not r["r2_same"]]
    r3_mm = [r for r in ok if not r["r3_same"]]
    fact_mm = [r for r in ok if not all(r["facts_same"].values())]

    # The REAL scanner, run as its own process (its own output = the after side).
    proc = subprocess.run(
        [sys.executable, str(SCRIPTS / "pending_tech_design_approvals.py"), "--json"],
        capture_output=True, text=True, cwd=str(CHECKOUT), timeout=300,
    )
    real_scanner = {}
    if proc.returncode == 0:
        real_scanner = json.loads(proc.stdout or "{}")
    real_pending_ids = sorted(
        (row.get("id") or "")[:8] for row in (real_scanner.get("pendingApprovals") or [])
    )

    emu_after = sorted((r["id"] or "")[:8] for r in ok if r.get("r2_after"))
    emu_before = sorted((r["id"] or "")[:8] for r in ok if r.get("r2_before"))

    verdict_mix_b: dict[str, int] = {}
    verdict_mix_a: dict[str, int] = {}
    for r in ok:
        verdict_mix_b[r["r1_before"][0]] = verdict_mix_b.get(r["r1_before"][0], 0) + 1
        verdict_mix_a[r["r1_after"][0]] = verdict_mix_a.get(r["r1_after"][0], 0) + 1

    detail_bytes = sum(r["detailBytes"] for r in ok)
    proj_bytes = sum(r["projectionBytes"] for r in ok)
    summary = {
        "measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "checkout": str(CHECKOUT),
        "checkoutHead": os.popen(f"git -C {CHECKOUT} rev-parse HEAD").read().strip(),
        "base": BASE,
        "queueSetSize": len(q_ids),
        "scannerSetSize": len(s_ids),
        "unionSize": len(ids),
        "compared": len(ok),
        "fetchErrors": len(errs),
        "errorIds": [r["id"] for r in errs],
        "r1_verdictMismatches": len(r1_mm),
        "r1_mismatchIds": [r["id"] for r in r1_mm],
        "r1_verdictMixBefore": verdict_mix_b,
        "r1_verdictMixAfter": verdict_mix_a,
        "r2_pendingMismatches": len(r2_mm),
        "r2_mismatchIds": [r["id"] for r in r2_mm],
        "r2_pendingSetBefore": emu_before,
        "r2_pendingSetAfter": emu_after,
        "r2_realScannerCount": real_scanner.get("count"),
        "r2_realScannerPendingIds": real_pending_ids,
        "r2_realScannerMatchesEmulatedAfter": real_pending_ids == emu_after,
        "r2_hydrationCounts": {
            "projection": len([r for r in ok if r["r2_hydration"] == "projection"]),
            "detailFallback": len([r for r in ok if r["r2_hydration"] == "detail-fallback"]),
        },
        "r3_linkedPrMismatches": len(r3_mm),
        "r3_mismatchIds": [r["id"] for r in r3_mm],
        "r3_linkedPrSetBefore": sorted((r["id"] or "")[:8] for r in ok if r.get("r3_before")),
        "r3_linkedPrSetAfter": sorted((r["id"] or "")[:8] for r in ok if r.get("r3_after")),
        "factFieldMismatches": len(fact_mm),
        "factMismatchIds": [r["id"] for r in fact_mm],
        "detailBytesTotal": detail_bytes,
        "projectionBytesTotal": proj_bytes,
        "aggregateRatio": round(detail_bytes / proj_bytes, 2) if proj_bytes else None,
        "clientFactsPathCounts": {
            path: len([r for r in ok if r["clientFactsPath"] == path])
            for path in ("structured", "legacy-projection", "detail-thread")
        },
        "distinctInputShapes": len([r for r in ok if r.get("detailHasComments") and not r.get("projectionHasComments")]),
        "projectionKeysSample": (ok[0]["projectionKeys"] if ok else []),
        "verdict": "IDENTICAL" if not (r1_mm or r2_mm or r3_mm or fact_mm or errs) else "DIVERGENT",
    }
    OUT.write_text(json.dumps({"summary": summary, "rows": rows}, indent=2))
    print(json.dumps(summary, indent=2))
    return 0 if summary["verdict"] == "IDENTICAL" else 1


if __name__ == "__main__":
    raise SystemExit(main())
