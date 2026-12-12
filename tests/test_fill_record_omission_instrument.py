"""The per-hour projection-omission instrument (task f597a4a3, AC1).

An hour in which the projection omitted a task is an hour whose Neon egress
is SMALLER than the change's real traffic, so the record's hours-normalised
ratio reads it as a BIGGER reduction: the measurement would flatter the
failure.  The fill therefore refuses to write the after row unless EVERY
hour of the derived window is instrumented and clean -- and it refuses an
UNCOVERED hour too, because an unmeasured hour cannot be shown to have been
clean, and "no report" is not "no omission".

The fixture is the record itself: the after row's window is derived from the
deploy instant the record already carries, so these tests exercise the same
derivation the real after read will.
"""

import json
import pathlib
import subprocess
import sys
from datetime import datetime, timedelta, timezone

import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
FILL = REPO_ROOT / "scripts" / "fill_record.py"
DOC = REPO_ROOT / "docs" / "ops" / "tasks-neon-egress-measurement.md"

AFTER_FROM = "2026-12-12T11:00:00Z"
AFTER_TO = "2026-12-13T11:00:00Z"
LEDGER_PATH = "/Volumes/WD1/ac1-instrument/omission-ledger.jsonl"
START = datetime(2026, 12, 12, 11, 0, tzinfo=timezone.utc)


def _stamp(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _series():
    buckets = []
    for index in range(24):
        frm = START + timedelta(hours=index)
        buckets.append(
            {
                "timeframe_start": _stamp(frm),
                "timeframe_end": _stamp(frm + timedelta(hours=1)),
                "public_network_transfer_bytes": 1000 * (index + 1),
                "private_network_transfer_bytes": 0,
            }
        )
    return buckets


def _read():
    series = _series()
    return {
        "window": {"from": AFTER_FROM, "to": AFTER_TO},
        "buckets": len(series),
        "dropped_partial_tail": 0,
        "public_network_transfer_bytes": sum(
            bucket["public_network_transfer_bytes"] for bucket in series
        ),
        "series": series,
        "read_at": "2026-12-13T13:28:48Z",
        "projected_monthly_bytes": 123456,
    }


def _writes():
    # The same lag after its own window's close as the before row records
    # (+2 h 28 m 55 s), which is what the fill compares like-for-like.
    return {
        "window": {"from": AFTER_FROM, "to": AFTER_TO},
        "tasks_touched_in_window": 5,
        "measured_at": "2026-12-13T13:28:55Z",
    }


def _ledger(path: pathlib.Path, omission_hour=None, missing=()):
    lines = []
    for index in range(24):
        if index in missing:
            continue
        count = 3 if omission_hour == index else 0
        lines.append(
            json.dumps(
                {
                    "recorded_at": _stamp(START + timedelta(hours=index)),
                    "lane": "Rowan",
                    "projection": True,
                    "omission_count": count,
                    "degraded": bool(count),
                    "omitted_task_ids": ["f597a4a3"] if count else [],
                }
            )
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def _doc(tmp_path: pathlib.Path, drop_rule=False) -> pathlib.Path:
    doc = DOC.read_text(encoding="utf-8")
    ledger = tmp_path / "omission-ledger.jsonl"
    doc = doc.replace(LEDGER_PATH, str(ledger))
    if drop_rule:
        start = doc.index("<!-- instrument-rule: after -->")
        end = doc.index("<!-- instrument-result: after -->")
        doc = doc[:start] + doc[end:]
    path = tmp_path / "record.md"
    path.write_text(doc, encoding="utf-8")
    return path


def _run(tmp_path: pathlib.Path, ledger: pathlib.Path, drop_rule=False):
    doc_path = _doc(tmp_path, drop_rule=drop_rule)
    read_path = tmp_path / "read.json"
    read_path.write_text(json.dumps(_read()), encoding="utf-8")
    writes_path = tmp_path / "writes.json"
    writes_path.write_text(json.dumps(_writes()), encoding="utf-8")
    out_path = tmp_path / "out.md"
    result = subprocess.run(
        [
            sys.executable,
            str(FILL),
            str(read_path),
            str(doc_path),
            str(out_path),
            str(writes_path),
            "--row",
            "after",
        ],
        capture_output=True,
        text=True,
    )
    return result, out_path


def test_a_clean_instrumented_window_is_written(tmp_path):
    ledger = _ledger(tmp_path / "omission-ledger.jsonl")
    result, out_path = _run(tmp_path, ledger)
    assert result.returncode == 0, result.stderr
    written = out_path.read_text(encoding="utf-8")
    body = written.split("<!-- instrument-result: after -->", 1)[1]
    body = body.split("```json", 1)[1].split("```", 1)[0]
    instrument = json.loads(body)
    assert instrument["status"] if "status" in instrument else True
    assert len(instrument["hours"]) == 24
    assert instrument["max_omission_count"] == 0
    assert all(hour["covered"] for hour in instrument["hours"])
    assert all(hour["max_omission_count"] == 0 for hour in instrument["hours"])
    assert "24 h instrumented and clean" in written
    # The row beside the after row carries the summary.
    row = [ln for ln in written.splitlines() if ln.startswith("| Projection-omission instrument")]
    assert len(row) == 1
    assert "_pending" not in row[0]


def test_an_omission_hour_refuses_the_after_row(tmp_path):
    ledger = _ledger(tmp_path / "omission-ledger.jsonl", omission_hour=7)
    result, out_path = _run(tmp_path, ledger)
    assert result.returncode == 1
    assert result.stderr.startswith("REFUSING TO WRITE:")
    assert "projection omission" in result.stderr
    assert not out_path.exists()


def test_an_uncovered_hour_refuses_the_after_row(tmp_path):
    ledger = _ledger(tmp_path / "omission-ledger.jsonl", missing=(3,))
    result, out_path = _run(tmp_path, ledger)
    assert result.returncode == 1
    assert result.stderr.startswith("REFUSING TO WRITE:")
    assert "no instrument coverage" in result.stderr
    assert not out_path.exists()


def test_a_missing_ledger_refuses_the_after_row(tmp_path):
    ledger = tmp_path / "omission-ledger.jsonl"
    ledger.parent.mkdir(parents=True, exist_ok=True)
    # The ledger path the doc names does not exist at all.
    result, out_path = _run(tmp_path, ledger)
    assert result.returncode == 1
    assert result.stderr.startswith("REFUSING TO WRITE:")
    assert "does not exist" in result.stderr
    assert not out_path.exists()


def test_a_document_without_the_instrument_rule_refuses(tmp_path):
    ledger = _ledger(tmp_path / "omission-ledger.jsonl")
    result, out_path = _run(tmp_path, ledger, drop_rule=True)
    assert result.returncode == 1
    assert result.stderr.startswith("REFUSING TO WRITE:")
    assert "instrument-rule: after" in result.stderr
    assert not out_path.exists()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__]))
