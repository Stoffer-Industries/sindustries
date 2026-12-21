"""The fill's refusals state the window's own PROVENANCE.

A window in this record can be DERIVED (from the recorded deploy instant) or
RULED (stated in its own 'ruled-window' block, chosen in advance).  The fill
computes that distinction already -- `derived` is True by default and False on
the named branch, where a NAMED window is RULED in its own block -- but the
two refusals that speak to the operator hardcoded the DERIVED wording:

  * the wrong-window refusal quotes an authority ("the window DERIVED from
    the recorded deploy instant ...") and a hint ("The after row's window is
    DERIVED from the recorded deploy instant ...");
  * the unclosed-window refusal says "the derived after window ends ...".

Under a ruled window every one of those statements is false, and the hint's
stated remedy -- the window comes from the deploy instant -- is the wrong
action: it points at a key the block does not carry.

These tests pin the fix, and they pin its bounds:

  * the DERIVED wording is unchanged, byte for byte;
  * the RULED wording names the block and says the window was chosen in
    advance;
  * the fill still ACCEPTS the block's own window, and still REFUSES a read
    that carries its own window -- the arms are re-run here, not asserted
    from the diff.

This change is message text only.  Nothing about what is accepted or refused
moves, and no number moves.
"""

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).parents[1] / "scripts" / "fill_record.py"
SPEC = importlib.util.spec_from_file_location("fill_record_ruled_messages", MODULE_PATH)
fill_record = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(fill_record)


BEFORE_FROM = "2026-12-17T06:00:00Z"
BEFORE_TO = "2026-12-18T06:00:00Z"

# The RULED after window: stated in the block, chosen in advance.
RULED_FROM = "2026-12-20T19:00:00Z"
RULED_TO = "2026-12-21T19:00:00Z"

# The DERIVED after window's deploy instant.  floored to the hour and
# advanced by the block's own +24 h, 24 h long.
DEPLOY_INSTANT = "2026-12-17T20:08:12Z"
DERIVED_FROM = "2026-12-18T20:00:00Z"
DERIVED_TO = "2026-12-19T20:00:00Z"

# The DERIVED wording, as it stood before this change.  These are the exact
# strings: the fix must not touch a byte of them.
OLD_DERIVED_AUTHORITY = (
    "the window DERIVED from the recorded deploy instant for the "
    "after-row is 2026-12-20T19:00:00Z -> 2026-12-21T19:00:00Z"
)
OLD_DERIVED_HINT = (
    "The after row's window is DERIVED from the recorded deploy "
    "instant and is never chosen at read time: a read that supplies "
    "its own window (A's own read, say) can never be accepted, so "
    "before = after can never be recorded."
)
OLD_UNCLOSED = (
    "the derived after window ends 2026-12-21T19:00:00Z, which is AFTER the "
    "read's as-of instant (2026-12-21T10:00:00Z) — a window that has not closed "
    "cannot have a read; the read tool refuses an unclosed window too"
)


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
            "timeframe_start": "2026-12-17T06:00:00Z",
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
| Before (production) | {BEFORE_FROM} → {BEFORE_TO} | 1000 | 24 | _pending_ | 30000 |
| After (production, post-change) | {after_from} → {after_to} | _pending_ | _pending_ | _pending_ | _pending_ |

| Series | Window | Buckets | Witness |
| --- | --- | --- | --- |
| Before-window per-bucket series | {BEFORE_FROM} → {BEFORE_TO} | 24 | the fenced JSON block **`beta-before-window-series`** |
| After-window per-bucket series | {after_from} → {after_to} | 24 | the fenced JSON block **`beta-after-window-series`** |

{_series_block("beta-before-window-series", _filled_series())}
{_series_block("beta-after-window-series", [{"status": "PENDING"}])}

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


class DerivedWordingIsUnchangedTest(unittest.TestCase):
    """The bounds: the derived wording must not move by a byte."""

    def test_the_derived_authority_is_byte_for_byte_unchanged(self):
        self.assertEqual(
            fill_record.wrong_window_authority(
                "after", "beta-after", RULED_FROM, RULED_TO, True
            ),
            OLD_DERIVED_AUTHORITY,
        )

    def test_the_derived_hint_is_byte_for_byte_unchanged(self):
        self.assertEqual(
            fill_record.wrong_window_hint("after", True),
            OLD_DERIVED_HINT,
        )

    def test_the_derived_unclosed_message_is_byte_for_byte_unchanged(self):
        self.assertEqual(
            fill_record.unclosed_window_message(
                "2026-12-21T19:00:00Z", "2026-12-21T10:00:00Z", True
            ),
            OLD_UNCLOSED,
        )

    def test_the_before_row_wording_is_untouched(self):
        # The before row has its own authority and hint; this change is about
        # the after row's provenance, so the before row's words stand.
        self.assertEqual(
            fill_record.wrong_window_authority(
                "before", "beta-before", BEFORE_FROM, BEFORE_TO, True
            ),
            "the ruled window for the before-row is "
            "2026-12-17T06:00:00Z -> 2026-12-18T06:00:00Z",
        )
        self.assertIn("NAMED FALLBACK", fill_record.wrong_window_hint("before", True))


class RuledWordingNamesTheBlockTest(unittest.TestCase):
    """The fix: a ruled window says so, and names the block it is in."""

    def test_the_ruled_authority_names_the_block(self):
        authority = fill_record.wrong_window_authority(
            "after", "feb028e2-after", RULED_FROM, RULED_TO, False
        )
        self.assertIn("RULED", authority)
        self.assertIn("'ruled-window: feb028e2-after'", authority)
        self.assertNotIn("DERIVED", authority)
        self.assertIn(f"{RULED_FROM} -> {RULED_TO}", authority)

    def test_the_ruled_hint_says_the_window_was_chosen_in_advance(self):
        hint = fill_record.wrong_window_hint("after", False)
        self.assertIn("RULED", hint)
        self.assertIn("chosen in advance", hint)
        self.assertNotIn("deploy instant", hint)

    def test_the_ruled_unclosed_message_says_ruled(self):
        message = fill_record.unclosed_window_message(
            RULED_TO, "2026-12-21T10:00:00Z", False
        )
        self.assertIn("the ruled after window ends", message)
        self.assertNotIn("derived", message)


class FillArmsTest(unittest.TestCase):
    """Ash's two arms, re-run rather than read off the diff."""

    def _run_fill(self, doc, read, count, extra_args, admissibility=None):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            doc_path = tmp_path / "record.md"
            doc_path.write_text(doc, encoding="utf-8")
            read_path = tmp_path / "read.json"
            read_path.write_text(json.dumps(read), encoding="utf-8")
            count_path = tmp_path / "count.json"
            count_path.write_text(json.dumps(count), encoding="utf-8")
            out_path = tmp_path / "out.md"
            argv = [
                sys.executable,
                str(MODULE_PATH),
                str(read_path),
                str(doc_path),
                str(out_path),
                str(count_path),
            ] + extra_args
            if admissibility is not None:
                adm_path = tmp_path / "admissibility.json"
                adm_path.write_text(json.dumps(admissibility), encoding="utf-8")
                argv += ["--projection-admissibility", str(adm_path)]
            proc = subprocess.run(argv, capture_output=True, text=True)
            return proc

    def test_a_read_that_carries_its_own_window_is_still_refused(self):
        # ARM 2: the block governs; the read cannot choose.
        proc = self._run_fill(
            RULED_DOC,
            _read("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-21T10:00:00Z"),
            _count("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z"),
            ["--row", "after", "--ruled-window", "beta-after"],
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("the read covers", proc.stderr)
        self.assertIn(f"{RULED_FROM} -> {RULED_TO}", proc.stderr)
        # The refusal names the provenance, not the deploy instant.
        self.assertIn("RULED", proc.stderr)
        self.assertNotIn("DERIVED from the recorded deploy instant", proc.stderr)

    def test_the_fill_accepts_the_block_s_own_window(self):
        # ARM 1: a read that covers the block's ruled window passes the
        # window check.  It goes on to the admissibility gate, which is the
        # next thing that can refuse it -- NOT the window check.
        proc = self._run_fill(
            RULED_DOC,
            _read(RULED_FROM, RULED_TO, "2026-12-21T10:00:00Z"),
            _count(RULED_FROM, RULED_TO, RULED_TO),
            ["--row", "after", "--ruled-window", "beta-after"],
        )
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn("the read covers", proc.stderr)
        self.assertIn("--projection-admissibility", proc.stderr)

    def test_the_unclosed_window_refusal_says_ruled(self):
        proc = self._run_fill(
            RULED_DOC,
            _read(RULED_FROM, RULED_TO, "2026-12-21T10:00:00Z"),
            _count(RULED_FROM, RULED_TO, RULED_TO),
            ["--row", "after", "--ruled-window", "beta-after"],
            admissibility=_admissibility(RULED_FROM, RULED_TO),
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("the ruled after window ends", proc.stderr)
        self.assertNotIn("the derived after window ends", proc.stderr)


if __name__ == "__main__":
    unittest.main()
