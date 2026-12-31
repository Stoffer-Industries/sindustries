"""The fill's PAYLOAD speaks the window's provenance, and the ruled path
does not claim writes it does not make.

Two things in the record are claims about what the TOOL will do, not about a
number:

  * the payload names where the window came from (`window_source`) and
    reports the deploy instant (`deploy_instant`).  Both were hardcoded to
    the DERIVED shape: on a RULED window the payload said the window was
    "DERIVED from the recorded deploy instant", and it read
    `deploy_instant` -- a key a ruled block does not carry -- so it reported
    `null` for an instant the block records under `deploy_instant_recorded`;
  * the deploy-gap and separation cells say the fill writes them.  On the
    RULED path the fill does NOT: the writer is gated on `derived`, so both
    cells stay `_pending` after the fill runs, and a cell that claims a write
    the tool never makes is a claim the record cannot make.

These tests pin the fix and its bounds:

  * the DERIVED payload's wording is unchanged, byte for byte;
  * the RULED payload names the ruled window and reports the block's
    recorded instant;
  * the gap and separation cells are WRITTEN on BOTH paths -- each arm is
    run here, not read off the diff.

The gap and separation cells were, until this change, written on the
DERIVED path only: the writer was gated on `derived`, because the writer
had been written for the derived path's formula.  On the RULED path the
separation is NOT that formula -- the ruled window is not the derived
window, and it can stand any distance from it -- so a cell left for a hand
to fill had no authority to check the number against, while the record
carries the derived formula (`deploy gap + 48 h`) right beside it.  The
tool now measures the RULED path's cells from the record's own authority:
the block's recorded deploy instant and the two ruled windows' boundaries.

The payload is not written into the record, so this is a labelling fix: no
number moves, and no cell's value is decided by the payload.

The ruled path also carries three REFUSALS -- the block records no deploy
instant, the deploy gap is negative, and the separation is not positive.
They are the only thing standing between a malformed block and a wrong
number being written into the egress record instead of a refusal, so each
arm is run here: the fill exits non-zero with its own message, writes no
output document, and leaves the record byte for byte what it was.
"""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).parents[1] / "scripts" / "fill_record.py"

BEFORE_FROM = "2026-12-17T06:00:00Z"
BEFORE_TO = "2026-12-18T06:00:00Z"

# The RULED after window: stated in the block, chosen in advance.  The block
# carries the deploy instant under the RENAMED key.
RULED_FROM = "2026-12-20T19:00:00Z"
RULED_TO = "2026-12-21T19:00:00Z"
RULED_DEPLOY_INSTANT = "2026-12-18T19:08:12Z"

# The DERIVED after window: floor(2026-12-18T20:08:12Z) = 20:00, +24 h, 24 h
# long.  The deploy instant must be strictly after the before-window's close.
DEPLOY_INSTANT = "2026-12-18T20:08:12Z"
DERIVED_FROM = "2026-12-19T20:00:00Z"
DERIVED_TO = "2026-12-20T20:00:00Z"

# The DERIVED payload wording, as it stood before this change.  These are the
# exact strings: the fix must not touch a byte of them.
OLD_DERIVED_WINDOW_SOURCE = (
    "DERIVED from the recorded deploy instant ('ruled-window: after' block)"
)
RULED_WINDOW_SOURCE = "the ruled window (the 'ruled-window: after' block)"


def _ruled_block(name, body):
    return (
        f"<!-- ruled-window: {name} -->\n\n"
        "```json\n"
        + json.dumps(body, indent=2)
        + "\n```\n"
    )


def _series_block(name, body):
    return (
        f"<!-- series-block: {name} -->\n\n"
        "```json\n"
        + json.dumps(body, indent=2)
        + "\n```\n"
    )


def _filled_series():
    return [
        {
            "timeframe_start": BEFORE_FROM,
            "timeframe_end": "2026-12-17T07:00:00Z",
            "public_network_transfer_bytes": 10,
            "private_network_transfer_bytes": 0,
        }
    ]


def _doc(after_block, after_from, after_to):
    """One A/B pair in one level-2 section.

    `after_block` is the body of the 'beta-after' block, verbatim: the ruled
    shape and the derived shape differ only in that block.
    """
    return f"""# A record with one A/B pair

## 5. The pair

### 5.1 the ruling

{_ruled_block("before", {
    "ruled": {"from": BEFORE_FROM, "to": BEFORE_TO},
    "buckets": 24,
    "fallbacks": [],
    "reanchor": None,
})}
{_ruled_block("beta-after", after_block)}

### 5.2 record

| Window | UTC boundaries | `data_transfer_bytes` | Observed hours | Task writes | Projected monthly bytes |
| --- | --- | --- | --- | --- | --- |
| Before (production) | {BEFORE_FROM} → {BEFORE_TO} | 1000 | 24 | 6 tasks touched (lower bound) — as-of 2026-12-18T07:00:00Z, +1 h 00 m after close | 30000 |
| After (production, post-change) | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ |

| Series | Window | Buckets | Witness |
| --- | --- | --- | --- |
| Before-window per-bucket series | {BEFORE_FROM} → {BEFORE_TO} | 24 | the fenced JSON block **`beta-before-window-series`** |
| After-window per-bucket series | _pending_ | _pending_ | the fenced JSON block **`beta-after-window-series`** |

{_series_block("beta-before-window-series", _filled_series())}
{_series_block("beta-after-window-series", [{"status": "PENDING"}])}

| Deploy gap | the distance from the before-window's close to the recorded deploy instant | _pending — measured at deploy time_ |
| Before→after separation | the distance between the two windows' midpoints | _pending — written by the fill on the DERIVED path_ |

<!-- projection-admissibility: beta-after -->

```json
{{"status": "PENDING"}}
```
"""


RULED_BLOCK = {
    "task": "feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c",
    "ruled": {"from": RULED_FROM, "to": RULED_TO},
    "buckets": 24,
    "fallbacks": [],
    "reanchor": None,
    "deploy_instant_recorded": RULED_DEPLOY_INSTANT,
}
DERIVED_BLOCK = {
    "derive": {"start_offset_hours": 24, "length_hours": 24, "align": "hour"},
    "deploy_instant": DEPLOY_INSTANT,
    "buckets": 24,
}

RULED_DOC = _doc(RULED_BLOCK, RULED_FROM, RULED_TO)
DERIVED_DOC = _doc(DERIVED_BLOCK, DERIVED_FROM, DERIVED_TO)


def _read(window_from, window_to, read_at, buckets=24):
    from datetime import datetime, timedelta, timezone

    def stamp(text):
        return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)

    start = stamp(window_from)
    series = []
    for index in range(buckets):
        bucket_start = start + timedelta(hours=index)
        bucket_end = bucket_start + timedelta(hours=1)
        series.append(
            {
                "timeframe_start": bucket_start.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "timeframe_end": bucket_end.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "public_network_transfer_bytes": 1000,
                "private_network_transfer_bytes": 0,
            }
        )
    return {
        "read_at": read_at,
        "window": {"from": window_from, "to": window_to},
        "buckets": buckets,
        "series": series,
        "public_network_transfer_bytes": 1000 * buckets,
        "private_network_transfer_bytes": 0,
        "projected_monthly_bytes": 1000 * buckets * 30,
        "dropped_partial_tail": 0,
    }


def _count(window_from, window_to, measured_at):
    return {
        "window": {"from": window_from, "to": window_to},
        "tasks_touched_in_window": 6,
        "measured_at": measured_at,
        "tasks_listed": 601,
    }


def _admissibility(window_from, window_to):
    hours = [
        {
            "admissible": True,
            "maxOmissionCount": 0,
            "completedRuns": 2,
            "nonVacuousRuns": 2,
            "maxHydratedTaskCount": 3,
        }
        for _ in range(24)
    ]
    return {
        "window": {"from": window_from, "to": window_to},
        "admissible": True,
        "omissionCountTotal": 0,
        "hours": hours,
    }


def _row(text, prefix):
    """The row that starts with `prefix`, as a line."""
    for line in text.split("\n"):
        if line.startswith(prefix):
            return line
    return ""


def _run_fill(doc, read, count, admissibility):
    """Run the fill over `doc`; return (proc, out_text, record_bytes_after).

    `record_bytes_after` is the INPUT record's bytes after the run: a
    refusal must leave the record exactly as it was.  The fill writes its
    output document only at the very end, so a refusal must leave no
    output document either.
    """
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        doc_path = tmp_path / "record.md"
        doc_path.write_text(doc, encoding="utf-8")
        read_path = tmp_path / "read.json"
        read_path.write_text(json.dumps(read), encoding="utf-8")
        count_path = tmp_path / "count.json"
        count_path.write_text(json.dumps(count), encoding="utf-8")
        adm_path = tmp_path / "admissibility.json"
        adm_path.write_text(json.dumps(admissibility), encoding="utf-8")
        out_path = tmp_path / "out.md"
        proc = subprocess.run(
            [
                sys.executable,
                str(MODULE_PATH),
                str(read_path),
                str(doc_path),
                str(out_path),
                str(count_path),
                "--row",
                "after",
                "--ruled-window",
                "beta-after",
                "--projection-admissibility",
                str(adm_path),
            ],
            capture_output=True,
            text=True,
        )
        written = out_path.read_text(encoding="utf-8") if out_path.exists() else ""
        return proc, written, doc_path.read_bytes()


class PayloadProvenanceTest(unittest.TestCase):
    """The payload names the window's own provenance."""

    def _run_fill(self, doc, read, count, admissibility):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            doc_path = tmp_path / "record.md"
            doc_path.write_text(doc, encoding="utf-8")
            read_path = tmp_path / "read.json"
            read_path.write_text(json.dumps(read), encoding="utf-8")
            count_path = tmp_path / "count.json"
            count_path.write_text(json.dumps(count), encoding="utf-8")
            adm_path = tmp_path / "admissibility.json"
            adm_path.write_text(json.dumps(admissibility), encoding="utf-8")
            out_path = tmp_path / "out.md"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(MODULE_PATH),
                    str(read_path),
                    str(doc_path),
                    str(out_path),
                    str(count_path),
                    "--row",
                    "after",
                    "--ruled-window",
                    "beta-after",
                    "--projection-admissibility",
                    str(adm_path),
                ],
                capture_output=True,
                text=True,
            )
            written = out_path.read_text(encoding="utf-8") if out_path.exists() else ""
            return proc, written

    def _fill_ruled(self):
        return self._run_fill(
            RULED_DOC,
            _read(RULED_FROM, RULED_TO, "2026-12-21T19:00:01Z"),
            _count(RULED_FROM, RULED_TO, "2026-12-21T20:00:00Z"),
            _admissibility(RULED_FROM, RULED_TO),
        )

    def _fill_derived(self):
        return self._run_fill(
            DERIVED_DOC,
            _read(DERIVED_FROM, DERIVED_TO, "2026-12-20T20:00:01Z"),
            _count(DERIVED_FROM, DERIVED_TO, "2026-12-20T21:00:00Z"),
            _admissibility(DERIVED_FROM, DERIVED_TO),
        )

    def test_the_derived_payload_window_source_is_byte_for_byte_unchanged(self):
        proc, _ = self._fill_derived()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["window_source"], OLD_DERIVED_WINDOW_SOURCE)

    def test_the_derived_payload_reports_the_deploy_instant(self):
        proc, _ = self._fill_derived()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["deploy_instant"], DEPLOY_INSTANT)

    def test_the_ruled_payload_names_the_ruled_window(self):
        proc, _ = self._fill_ruled()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["window_source"], RULED_WINDOW_SOURCE)
        self.assertNotIn("DERIVED", payload["window_source"])

    def test_the_ruled_payload_reports_the_recorded_instant(self):
        proc, _ = self._fill_ruled()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        # The block records the instant under 'deploy_instant_recorded'; the
        # payload must report it, not null.
        self.assertEqual(payload["deploy_instant"], RULED_DEPLOY_INSTANT)


class RuledPathWritesNoCellTest(unittest.TestCase):
    """The gap and separation cells are written on BOTH paths.

    The RULED path used to leave them pending -- the writer was gated on
    `derived` -- which left two measured cells to be written by hand with no
    authority to check the number against, on the one path whose separation
    is NOT the derived path's formula.
    """

    def _run_fill(self, doc, read, count, admissibility):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            doc_path = tmp_path / "record.md"
            doc_path.write_text(doc, encoding="utf-8")
            read_path = tmp_path / "read.json"
            read_path.write_text(json.dumps(read), encoding="utf-8")
            count_path = tmp_path / "count.json"
            count_path.write_text(json.dumps(count), encoding="utf-8")
            adm_path = tmp_path / "admissibility.json"
            adm_path.write_text(json.dumps(admissibility), encoding="utf-8")
            out_path = tmp_path / "out.md"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(MODULE_PATH),
                    str(read_path),
                    str(doc_path),
                    str(out_path),
                    str(count_path),
                    "--row",
                    "after",
                    "--ruled-window",
                    "beta-after",
                    "--projection-admissibility",
                    str(adm_path),
                ],
                capture_output=True,
                text=True,
            )
            written = out_path.read_text(encoding="utf-8") if out_path.exists() else ""
            return proc, written

    def test_the_ruled_path_writes_the_gap_and_separation_cells(self):
        proc, written = self._run_fill(
            RULED_DOC,
            _read(RULED_FROM, RULED_TO, "2026-12-21T19:00:01Z"),
            _count(RULED_FROM, RULED_TO, "2026-12-21T20:00:00Z"),
            _admissibility(RULED_FROM, RULED_TO),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        gap = _row(written, "| Deploy gap")
        separation = _row(written, "| Before→after separation")
        self.assertNotIn("pending", gap.lower())
        self.assertNotIn("pending", separation.lower())
        # The gap is measured from the block's recorded deploy instant
        # (2026-12-18T19:08:12Z), floored to the hour, against the
        # before-window's close (2026-12-18T06:00:00Z): +13 h.
        self.assertIn("+13 h 0 m", gap)
        self.assertIn("+13 h 8 m 12 s", gap)

    def test_the_ruled_path_separation_is_measured_not_derived(self):
        """The ruled separation is the two windows' MIDPOINTS, not the
        derived path's `deploy gap + 48 h`.

        The ruled window stands +24 h beyond the derived one, so the derived
        formula is 24 h short of the ruled separation.  A cell written by
        hand has nothing to check the number against, which is how a 61 h
        separation would reach a record that says 85 h.
        """
        proc, written = self._run_fill(
            RULED_DOC,
            _read(RULED_FROM, RULED_TO, "2026-12-21T19:00:01Z"),
            _count(RULED_FROM, RULED_TO, "2026-12-21T20:00:00Z"),
            _admissibility(RULED_FROM, RULED_TO),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        separation = _row(written, "| Before→after separation")
        value = separation.split(" | ")[2]
        self.assertTrue(value.startswith("+85 h 0 m"), value)
        self.assertNotIn("+61 h 0 m — the distance", value)
        # ... and the cell says so, so the derived formula is not copied into
        # the ruled path by a later hand.
        self.assertIn("deploy gap + 48 h", value)

    def test_the_ruled_path_writes_the_cells_from_the_record_authority(self):
        """The written cells name the authority they were measured from."""
        proc, written = self._run_fill(
            RULED_DOC,
            _read(RULED_FROM, RULED_TO, "2026-12-21T19:00:01Z"),
            _count(RULED_FROM, RULED_TO, "2026-12-21T20:00:00Z"),
            _admissibility(RULED_FROM, RULED_TO),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        separation = _row(written, "| Before→after separation")
        self.assertIn(BEFORE_FROM, separation)
        self.assertIn(BEFORE_TO, separation)
        self.assertIn(RULED_FROM, separation)
        self.assertIn(RULED_TO, separation)

    def test_the_derived_path_writes_the_gap_and_separation_cells(self):
        proc, written = self._run_fill(
            DERIVED_DOC,
            _read(DERIVED_FROM, DERIVED_TO, "2026-12-20T20:00:01Z"),
            _count(DERIVED_FROM, DERIVED_TO, "2026-12-20T21:00:00Z"),
            _admissibility(DERIVED_FROM, DERIVED_TO),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        gap = _row(written, "| Deploy gap")
        separation = _row(written, "| Before→after separation")
        self.assertNotIn("pending", gap.lower())
        self.assertNotIn("pending", separation.lower())
        self.assertIn("deploy gap + 48 h", separation)


class RuledPathRefusalTest(unittest.TestCase):
    """The ruled path's three refusal guards are RUN, not assumed.

    `ruled_gap_and_separation()` adds three `fail()` guards -- the block
    records no deploy instant, the deploy gap is negative, and the
    separation is not positive -- and a guard that is never run is not a
    guard.  These three are the only thing standing between a malformed
    block and a wrong number being written into the egress record instead
    of a refusal, so each arm is run here: the fill exits non-zero with
    its own message, no output document is written, and the record is
    left byte for byte what it was.
    """

    def test_a_block_with_no_deploy_instant_is_refused(self):
        # The block carries a ruled window but no recorded instant: the gap
        # cannot be measured from the record's own authority.
        block = {k: v for k, v in RULED_BLOCK.items() if k != "deploy_instant_recorded"}
        doc = _doc(block, RULED_FROM, RULED_TO)
        proc, written, record = _run_fill(
            doc,
            _read(RULED_FROM, RULED_TO, "2026-12-21T19:00:01Z"),
            _count(RULED_FROM, RULED_TO, "2026-12-21T20:00:00Z"),
            _admissibility(RULED_FROM, RULED_TO),
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("records no deploy instant", proc.stderr)
        # The refusal names the key the ruled path reads.
        self.assertIn("deploy_instant_recorded", proc.stderr)
        self.assertEqual(written, "")
        self.assertEqual(record, doc.encode("utf-8"))

    def test_a_deploy_instant_before_the_before_window_close_is_refused(self):
        # The recorded instant (2026-12-17T12:00:00Z) is BEFORE the
        # before-window's close (2026-12-18T06:00:00Z), so the gap is
        # negative -- and a negative gap is not a distance.
        block = dict(RULED_BLOCK)
        block["deploy_instant_recorded"] = "2026-12-17T12:00:00Z"
        doc = _doc(block, RULED_FROM, RULED_TO)
        proc, written, record = _run_fill(
            doc,
            _read(RULED_FROM, RULED_TO, "2026-12-21T19:00:01Z"),
            _count(RULED_FROM, RULED_TO, "2026-12-21T20:00:00Z"),
            _admissibility(RULED_FROM, RULED_TO),
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("the deploy gap is negative", proc.stderr)
        self.assertEqual(written, "")
        self.assertEqual(record, doc.encode("utf-8"))

    def test_an_after_window_that_opens_before_the_before_window_closes_is_refused(self):
        # The after window OPENS before the before window closes -- it
        # overlaps it -- so the two windows' midpoints are out of order and
        # the separation is negative.  The deploy instant still sits after
        # the before-window's close, so the gap guard passes and the
        # separation guard is the one that refuses.
        after_from = "2026-12-17T00:00:00Z"
        after_to = "2026-12-18T00:00:00Z"
        block = dict(RULED_BLOCK)
        block["ruled"] = {"from": after_from, "to": after_to}
        doc = _doc(block, after_from, after_to)
        proc, written, record = _run_fill(
            doc,
            _read(after_from, after_to, "2026-12-21T19:00:01Z"),
            _count(after_from, after_to, "2026-12-18T01:00:00Z"),
            _admissibility(after_from, after_to),
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("separation is not positive", proc.stderr)
        self.assertEqual(written, "")
        self.assertEqual(record, doc.encode("utf-8"))


if __name__ == "__main__":
    unittest.main()
