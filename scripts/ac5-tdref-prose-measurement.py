#!/usr/bin/env python3
"""Measure the compact workflow projection's tech-design prose overhead.

This is the script the AC5 differential document cites. It reads every active
task from production, fetches both the detail payload and the compact
workflow projection, and reports how many projection bytes are spent on
tech-design comment prose -- and what the shipped trim changes.

The population is every ACTIVE task. That is the union the document measures:
the queue reader's task sets and the pending-approval scanner's task set are
both subsets of the active set (same statuses, the scanner filters by
`needs_tech_design_review`), so the active set IS that union.

The split rule is the rule the document states:

  * the reference and the prose are separated by the FIRST HTTP(S) URL token
    in the value (trailing sentence punctuation ".,);" stripped); the prose is
    everything left in the field after that token, stripped;
  * where the value holds no URL at all, the leading single-token line is a
    repo path -- a pointer, not prose -- and the prose is the remainder;
  * a value that is empty is an ABSENT reference: not a URL, and not prose.

Rows carry `kind` so an absent field is never counted as a present URL, and
`ratioIfShipped` so the counterfactual under the shipped rule (the field
becomes the URL, or `null` when the value holds no URL) stays reproducible.

Usage:

    python3 scripts/ac5-tdref-prose-measurement.py --out evidence.json
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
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

URLRE = re.compile(r"https?://\S+")
TRAILING_PUNCTUATION = ".,);"

RULE = (
    "first HTTP(S) URL token (trailing .,); stripped); prose = remainder stripped; "
    "where no URL is present the leading single-token line is a repo path and the "
    "prose is the remainder; an empty value is an absent reference"
)


def api_get(path: str, tries: int = 4) -> tuple[dict | None, int, int]:
    """GET one API path, returning (parsed body, raw byte length, status)."""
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


def split_ref(ref: str) -> dict[str, Any]:
    """Split a `techDesignRef` into its reference and its prose."""
    if not ref:
        return {"kind": "empty", "urlLen": 0, "pathLen": 0, "proseLen": 0, "removedLen": 0}

    match = URLRE.search(ref)
    if match:
        url = match.group(0).rstrip(TRAILING_PUNCTUATION)
        prose = ref.replace(url, "", 1).strip()
        return {
            "kind": "url",
            "urlLen": len(url),
            "pathLen": 0,
            "proseLen": len(prose),
            # under the shipped rule the field keeps the URL and drops the prose
            "removedLen": len(prose),
        }

    first_line = ref.split("\n", 1)[0].strip()
    if first_line and len(first_line.split()) == 1:
        prose = ref[len(first_line):].strip()
        return {
            "kind": "path",
            "urlLen": 0,
            "pathLen": len(first_line),
            "proseLen": len(prose),
            # under the shipped rule a value with no URL projects `null`
            "removedLen": len(ref),
        }

    prose = ref.strip()
    return {
        "kind": "prose-only",
        "urlLen": 0,
        "pathLen": 0,
        "proseLen": len(prose),
        "removedLen": len(prose),
    }


def measure(task_id: str) -> dict[str, Any]:
    detail, detail_bytes, detail_status = api_get(f"/tasks/{task_id}")
    proj, proj_bytes, proj_status = api_get(f"/tasks/{task_id}/workflow-projection")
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
    ref = p.get("techDesignRef") or ""
    split = split_ref(ref)

    # The field as it was BEFORE the trim: the projection used to ship the
    # first non-empty tagged value (URL + comment prose). The reader's own
    # legacy rule still reconstructs that value from the detail payload, so
    # the pre-trim measurement stays re-derivable after the trim deploys.
    legacy_ref = scanner_mod.tech_design_url(d) or ""
    legacy = split_ref(legacy_ref)
    removed = max(len(legacy_ref) - len(ref), 0)

    out.update(
        {
            "status": d.get("status"),
            "taskType": d.get("taskType"),
            "detailBytes": detail_bytes,
            "projBytes": proj_bytes,
            "refLen": len(ref),
            "urlLen": split["urlLen"],
            "pathLen": split["pathLen"],
            "proseLen": split["proseLen"],
            "kind": split["kind"],
            "removedLen": split["removedLen"],
            "hasTechDesign": p.get("hasTechDesign"),
            "ratio": round(detail_bytes / max(proj_bytes, 1), 2),
            "ratioIfTrimmed": round(detail_bytes / max(proj_bytes - split["proseLen"], 1), 2),
            "ratioIfShipped": round(detail_bytes / max(proj_bytes - split["removedLen"], 1), 2),
            "share": round(split["proseLen"] / max(proj_bytes, 1), 4),
            "preTrimRefLen": len(legacy_ref),
            "preTrimUrlLen": legacy["urlLen"],
            "preTrimPathLen": legacy["pathLen"],
            "preTrimProseLen": legacy["proseLen"],
            "preTrimKind": legacy["kind"],
            "preTrimRemovedBytes": removed,
            "preTrimProjBytes": proj_bytes + removed,
            "preTrimRatio": round(detail_bytes / max(proj_bytes + removed, 1), 2),
            "preTrimShare": round(legacy["proseLen"] / max(proj_bytes + removed, 1), 4),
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

    total_detail = sum(r["detailBytes"] for r in rows)
    total_proj = sum(r["projBytes"] for r in rows)
    total_prose = sum(r["proseLen"] for r in rows)
    total_removed = sum(r["preTrimRemovedBytes"] for r in rows)
    total_pre_trim_proj = total_proj + total_removed
    total_pre_trim_prose = sum(r["preTrimProseLen"] for r in rows)
    kinds: dict[str, int] = {}
    pre_trim_kinds: dict[str, int] = {}
    for r in rows:
        kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
        pre_trim_kinds[r["preTrimKind"]] = pre_trim_kinds.get(r["preTrimKind"], 0) + 1

    summary = {
        "measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "serverVersion": server_version,
        "population": "union of the queue lane's task set and the pending-approval scanner's task set",
        "rule": RULE,
        "tasks": len(rows),
        "fetchErrors": len(errors),
        "kindCounts": kinds,
        "tasksWithRef": kinds.get("url", 0) + kinds.get("path", 0) + kinds.get("prose-only", 0),
        "tasksCarryingProse": len([r for r in rows if r["proseLen"] > 0]),
        "tasksUrlOnly": len([r for r in rows if r["kind"] == "url" and r["proseLen"] == 0]),
        "tasksUrlWithProse": len([r for r in rows if r["kind"] == "url" and r["proseLen"] > 0]),
        "tasksPathNoUrl": kinds.get("path", 0),
        "tasksProseOnly": kinds.get("prose-only", 0),
        "tasksNoRef": kinds.get("empty", 0),
        "totalProseBytes": total_prose,
        "totalDetailBytes": total_detail,
        "totalProjectionBytes": total_proj,
        "proseShareOfProjectionBytes": round(total_prose / max(total_proj, 1), 4),
        "aggregateRatio": round(total_detail / max(total_proj, 1), 2),
        "aggregateRatioIfShipped": round(
            total_detail / max(total_proj - sum(r["removedLen"] for r in rows), 1), 2
        ),
        "tasksAtOrAbove10x": len([r for r in rows if r["ratio"] >= 10]),
        "tasksAtOrAbove10xIfShipped": len([r for r in rows if r["ratioIfShipped"] >= 10]),
        "preTrim": {
            "note": (
                "the field as the projection shipped it before the trim: the first "
                "non-empty tagged value (URL + comment prose), reconstructed from the "
                "detail payload with the reader's own legacy rule"
            ),
            "kindCounts": pre_trim_kinds,
            "tasksCarryingProse": len([r for r in rows if r["preTrimProseLen"] > 0]),
            "tasksUrlWithProse": len(
                [r for r in rows if r["preTrimKind"] == "url" and r["preTrimProseLen"] > 0]
            ),
            "tasksUrlOnly": len(
                [r for r in rows if r["preTrimKind"] == "url" and r["preTrimProseLen"] == 0]
            ),
            "tasksPathNoUrl": len([r for r in rows if r["preTrimKind"] == "path"]),
            "tasksProseOnly": len([r for r in rows if r["preTrimKind"] == "prose-only"]),
            "tasksNoRef": pre_trim_kinds.get("empty", 0),
            "totalProseBytes": total_pre_trim_prose,
            "totalProjectionBytes": total_pre_trim_proj,
            "totalRemovedBytes": total_removed,
            "proseShareOfProjectionBytes": round(
                total_pre_trim_prose / max(total_pre_trim_proj, 1), 4
            ),
            "aggregateRatio": round(total_detail / max(total_pre_trim_proj, 1), 2),
            "aggregateRatioIfTrimmed": round(total_detail / max(total_proj, 1), 2),
            "tasksAtOrAbove10x": len([r for r in rows if r["preTrimRatio"] >= 10]),
            "tasksAtOrAbove10xIfTrimmed": len([r for r in rows if r["ratio"] >= 10]),
        },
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
            f"ratio {r['ratio']:>6}x | kind {r['kind']:<10} ref {r['refLen']:>5} "
            f"(url {r['urlLen']} + prose {r['proseLen']}) | shipped {r['ratioIfShipped']}x"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
