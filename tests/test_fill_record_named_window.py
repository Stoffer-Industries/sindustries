"""The fill resolves a window BY NAME and binds it to its own section.

The measurement record carries more than one A/B pair: §3's (the earlier
task) and §5's (this task).  Both tables carry the same row prefixes, and
before this change the fill's lookups were global, so a prefix that matched
two tables was ambiguous -- and a series row that named another window's
block sent the write to the wrong place, silently.

These tests pin the fix:

  * a window is resolved by the NAME of its 'ruled-window' block;
  * that block's section is the window's SCOPE, and every row, series
    block and admissibility artefact bound to the window must live in it;
  * a block that lives in another section is REFUSED, not written into.
"""

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).parents[1] / "scripts" / "fill_record.py"
SPEC = importlib.util.spec_from_file_location("fill_record_named_window", MODULE_PATH)
fill_record = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(fill_record)


BEFORE_FROM = "2026-12-10T08:00:00Z"
BEFORE_TO = "2026-12-11T08:00:00Z"

# The after window is DERIVED from the recorded deploy instant:
# floor(2026-12-10T20:08:12Z) = 2026-12-10T20:00:00Z, +24 h, 24 h long.
AFTER_FROM = "2026-12-11T20:00:00Z"
AFTER_TO = "2026-12-12T20:00:00Z"
DEPLOY_INSTANT = "2026-12-10T20:08:12Z"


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


def _pending_series():
    return [{"status": "PENDING"}]


def _filled_series():
    return [
        {
            "timeframe_start": "2026-12-10T08:00:00Z",
            "timeframe_end": "2026-12-10T09:00:00Z",
            "public_network_transfer_bytes": 10,
            "private_network_transfer_bytes": 0,
        }
    ]


def _section(title, prefix, before_window, after_window, before_filled=False,
             row_label="production"):
    """One level-2 section carrying one A/B pair."""
    return f"""## {title}

### {title}.1 the ruling

{_ruled_block(f"{prefix}-before", {
    "ruled": {"from": before_window[0], "to": before_window[1]},
    "buckets": 24,
    "fallbacks": [],
    "reanchor": None,
})}
{_ruled_block(f"{prefix}-after", {
    "derive": {"start_offset_hours": 24, "length_hours": 24, "align": "hour"},
    "deploy_instant": DEPLOY_INSTANT,
    "buckets": 24,
})}

### {title}.2 record

| Window | UTC boundaries | `data_transfer_bytes` | Observed hours | Task writes | Projected monthly bytes |
| --- | --- | --- | --- | --- | --- |
| Before ({row_label}) | {before_window[0]} → {before_window[1]} | _pending_ | 24 | _pending_ | _pending_ |
| After ({row_label}, post-change) | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ |

| Series | Window | Buckets | Witness |
| --- | --- | --- | --- |
| Before-window per-bucket series | {before_window[0]} → {before_window[1]} | 24 | the fenced JSON block **`{prefix}-before-window-series`** |
| After-window per-bucket series | _pending_ | _pending_ | the fenced JSON block **`{prefix}-after-window-series`** |

{_series_block(f"{prefix}-before-window-series", _filled_series() if before_filled else _pending_series())}
{_series_block(f"{prefix}-after-window-series", _pending_series())}
"""


DOC = f"""# A record with two A/B pairs

{_section("3. The first pair", "alpha", (BEFORE_FROM, BEFORE_TO), (AFTER_FROM, AFTER_TO), before_filled=True, row_label="production")}
{_section("5. The second pair", "beta", ("2026-12-17T06:00:00Z", "2026-12-18T06:00:00Z"), (AFTER_FROM, AFTER_TO), row_label="production, pre-change")}
"""


# Two pairs whose before-rows are BYTE-IDENTICAL: the same label, the same
# window, the same pending cells.  The scoped lookup finds the second pair's
# row; a document-wide first-occurrence replace would rewrite the FIRST
# pair's row instead -- silently, because the text matches.
IDENTICAL_ROWS_DOC = f"""# A record with two A/B pairs whose before-rows are identical

{_section("3. The first pair", "alpha", ("2026-12-17T06:00:00Z", "2026-12-18T06:00:00Z"), (AFTER_FROM, AFTER_TO), before_filled=True, row_label="production")}
{_section("5. The second pair", "beta", ("2026-12-17T06:00:00Z", "2026-12-18T06:00:00Z"), (AFTER_FROM, AFTER_TO), row_label="production")}
"""


def _before_row_text(text):
    """The pair's before-row, as a line."""
    for line in text.split("\n"):
        if line.startswith("| Before (production"):
            return line
    return ""


def _read(window_from, window_to, buckets=24):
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
        "read_at": "2026-12-12T20:34:00Z",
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


class NamedWindowResolutionTest(unittest.TestCase):
    def test_block_is_resolved_by_name_and_yields_its_section(self):
        body, scope = fill_record.ruled_anchor(DOC, "beta-after")
        self.assertEqual(body["deploy_instant"], DEPLOY_INSTANT)
        self.assertEqual(scope, "5. The second pair")

    def test_unknown_window_name_is_refused(self):
        body, scope = fill_record.ruled_anchor(DOC, "gamma-after")
        self.assertIsNone(body)
        self.assertIsNone(scope)

    def test_row_prefix_matching_two_tables_is_resolved_inside_the_scope(self):
        # Unscoped, the prefix matches two tables -- the ambiguity that made
        # the fill unusable for a record with more than one pair.
        with self.assertRaises(SystemExit):
            fill_record.row_cells(DOC, "| Before (production")
        _, row, cells = fill_record.row_cells(
            DOC, "| Before (production", "5. The second pair"
        )
        self.assertIn("2026-12-17T06:00:00Z", cells[1])

    def test_series_row_is_resolved_inside_the_scope(self):
        with self.assertRaises(SystemExit):
            fill_record.series_row(DOC, "after")
        _, row, cells, block = fill_record.series_row(
            DOC, "after", "5. The second pair"
        )
        self.assertEqual(block, "beta-after-window-series")

    def test_a_block_in_another_section_is_refused(self):
        # The fail-open case: the after-window's series written into another
        # window's block.  The fill must refuse instead.
        with self.assertRaises(SystemExit):
            fill_record.block_span(
                DOC, "alpha-after-window-series", "5. The second pair"
            )
        span = fill_record.block_span(
            DOC, "beta-after-window-series", "5. The second pair"
        )
        self.assertIn("PENDING", span.group("body"))

    def test_admissibility_anchor_is_per_window(self):
        # The record carries one anchor for 'after'; a named window needs its
        # own, in its own section.
        with self.assertRaises(SystemExit):
            fill_record.projection_admissibility_span(
                DOC, "beta-after", "5. The second pair"
            )


class NamedWindowFillTest(unittest.TestCase):
    def _run_fill(self, doc, read, count, extra_args):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            doc_path = tmp_path / "record.md"
            doc_path.write_text(doc, encoding="utf-8")
            read_path = tmp_path / "read.json"
            read_path.write_text(json.dumps(read), encoding="utf-8")
            count_path = tmp_path / "count.json"
            count_path.write_text(json.dumps(count), encoding="utf-8")
            out_path = tmp_path / "out.md"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(MODULE_PATH),
                    str(read_path),
                    str(doc_path),
                    str(out_path),
                    str(count_path),
                ]
                + extra_args,
                capture_output=True,
                text=True,
            )
            written = out_path.read_text(encoding="utf-8") if out_path.exists() else ""
            return proc, written

    def test_the_fill_writes_the_window_s_own_series_block(self):
        window = ("2026-12-17T06:00:00Z", "2026-12-18T06:00:00Z")
        proc, written = self._run_fill(
            DOC,
            _read(*window),
            _count(*window, "2026-12-18T06:34:09Z"),
            ["--row", "before", "--ruled-window", "beta-before"],
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("beta-before-window-series", written)
        # The FIRST pair's blocks are untouched.
        self.assertIn(
            '"public_network_transfer_bytes": 10', written
        )
        # The second pair's before block now carries the read's series.
        self.assertIn('"public_network_transfer_bytes": 1000', written)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["series_block_written"], "beta-before-window-series")

    def test_the_fill_refuses_when_the_window_s_section_has_no_series_row(self):
        # A section with no series row of its own: the fill must refuse, and
        # it must not fall back to another window's row.
        doc = DOC.replace(
            "| After-window per-bucket series | _pending_ | _pending_ | the fenced "
            "JSON block **`beta-after-window-series`** |\n",
            "",
            1,
        )
        window = ("2026-12-17T06:00:00Z", "2026-12-18T06:00:00Z")
        proc, written = self._run_fill(
            doc,
            _read(*window),
            _count(*window, "2026-12-18T06:34:09Z"),
            ["--row", "before", "--ruled-window", "beta-before"],
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("series row", proc.stderr)
        self.assertEqual(written, "")


class ScopedRowWriteTest(unittest.TestCase):
    """The WRITE lands in the section the scoped lookup chose."""

    def _run_fill(self, doc, read, count, extra_args):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            doc_path = tmp_path / "record.md"
            doc_path.write_text(doc, encoding="utf-8")
            read_path = tmp_path / "read.json"
            read_path.write_text(json.dumps(read), encoding="utf-8")
            count_path = tmp_path / "count.json"
            count_path.write_text(json.dumps(count), encoding="utf-8")
            out_path = tmp_path / "out.md"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(MODULE_PATH),
                    str(read_path),
                    str(doc_path),
                    str(out_path),
                    str(count_path),
                ]
                + extra_args,
                capture_output=True,
                text=True,
            )
            written = out_path.read_text(encoding="utf-8") if out_path.exists() else ""
            return proc, written

    def test_an_identical_earlier_row_is_not_the_one_written(self):
        window = ("2026-12-17T06:00:00Z", "2026-12-18T06:00:00Z")
        proc, written = self._run_fill(
            IDENTICAL_ROWS_DOC,
            _read(*window),
            _count(*window, "2026-12-18T06:34:09Z"),
            ["--row", "before", "--ruled-window", "beta-before"],
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        first_pair, second_pair = written.split("\n## 5. The second pair", 1)
        # The scoped lookup found the SECOND pair's row, so that is the one
        # the fill wrote: it no longer carries a pending cell.
        self.assertNotIn("_pending_", _before_row_text(second_pair))
        # The FIRST pair's byte-identical row is untouched.
        self.assertIn("_pending_", _before_row_text(first_pair))


if __name__ == "__main__":
    unittest.main()
