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

Run with: python -m unittest discover -s tests -p 'test_*.py'
"""

import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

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


def _admissibility(path: pathlib.Path):
    """A queue-projection admissibility artifact for the same derived window.

    The fill refuses the after row unless BOTH instruments admit it: the
    projection-admissibility artifact (the projection ledger's per-hour
    completed runs) and the omission ledger below.  This artifact is the
    projection side, admitted, so the omission instrument is the one under
    test in each case.
    """
    hours = []
    for index in range(24):
        hours.append(
            {
                "hour": _stamp(START + timedelta(hours=index)),
                "admissible": True,
                "completedRuns": 1,
                "maxOmissionCount": 0,
                "agents": ["Rowan"],
            }
        )
    artifact = {
        "window": {"from": AFTER_FROM, "to": AFTER_TO},
        "hours": hours,
        "admissible": True,
        "omissionCountTotal": 0,
        "completedRunCount": 24,
        "reasons": [],
    }
    path.write_text(json.dumps(artifact, indent=2) + "\n", encoding="utf-8")
    return path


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


class OmissionInstrumentTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.ledger = self.tmp / "omission-ledger.jsonl"

    def _doc(self, drop_rule=False):
        doc = DOC.read_text(encoding="utf-8")
        self.assertIn(LEDGER_PATH, doc)
        doc = doc.replace(LEDGER_PATH, str(self.ledger))
        if drop_rule:
            start = doc.index("<!-- instrument-rule: after -->")
            end = doc.index("<!-- instrument-result: after -->")
            doc = doc[:start] + doc[end:]
        path = self.tmp / "record.md"
        path.write_text(doc, encoding="utf-8")
        return path

    def _run(self, drop_rule=False):
        doc_path = self._doc(drop_rule=drop_rule)
        read_path = self.tmp / "read.json"
        read_path.write_text(json.dumps(_read()), encoding="utf-8")
        writes_path = self.tmp / "writes.json"
        writes_path.write_text(json.dumps(_writes()), encoding="utf-8")
        admissibility_path = _admissibility(self.tmp / "projection_admissibility.json")
        out_path = self.tmp / "out.md"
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
                "--projection-admissibility",
                str(admissibility_path),
            ],
            capture_output=True,
            text=True,
        )
        return result, out_path

    def test_a_clean_instrumented_window_is_written(self):
        _ledger(self.ledger)
        result, out_path = self._run()
        self.assertEqual(result.returncode, 0, result.stderr)
        written = out_path.read_text(encoding="utf-8")
        body = written.split("<!-- instrument-result: after -->", 1)[1]
        body = body.split("```json", 1)[1].split("```", 1)[0]
        instrument = json.loads(body)
        self.assertEqual(len(instrument["hours"]), 24)
        self.assertEqual(instrument["max_omission_count"], 0)
        self.assertTrue(all(hour["covered"] for hour in instrument["hours"]))
        self.assertTrue(all(hour["max_omission_count"] == 0 for hour in instrument["hours"]))
        self.assertIn("24 h instrumented and clean", written)
        row = [ln for ln in written.splitlines() if ln.startswith("| Projection-omission instrument")]
        self.assertEqual(len(row), 1)
        self.assertNotIn("_pending", row[0])

    def test_an_omission_hour_refuses_the_after_row(self):
        _ledger(self.ledger, omission_hour=7)
        result, out_path = self._run()
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stderr.startswith("REFUSING TO WRITE:"))
        self.assertIn("projection omission", result.stderr)
        self.assertFalse(out_path.exists())

    def test_an_uncovered_hour_refuses_the_after_row(self):
        _ledger(self.ledger, missing=(3,))
        result, out_path = self._run()
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stderr.startswith("REFUSING TO WRITE:"))
        self.assertIn("no instrument coverage", result.stderr)
        self.assertFalse(out_path.exists())

    def test_a_missing_ledger_refuses_the_after_row(self):
        result, out_path = self._run()
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stderr.startswith("REFUSING TO WRITE:"))
        self.assertIn("does not exist", result.stderr)
        self.assertFalse(out_path.exists())

    def test_a_document_without_the_instrument_rule_refuses(self):
        _ledger(self.ledger)
        result, out_path = self._run(drop_rule=True)
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stderr.startswith("REFUSING TO WRITE:"))
        self.assertIn("instrument-rule: after", result.stderr)
        self.assertFalse(out_path.exists())


if __name__ == "__main__":
    unittest.main()
