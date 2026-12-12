import importlib.util
import json
import tempfile
import unittest
from unittest.mock import patch
from datetime import datetime, timedelta, timezone
from pathlib import Path

MODULE_PATH = Path(__file__).parents[1] / "scripts" / "check_projection_admissibility.py"
SPEC = importlib.util.spec_from_file_location("check_projection_admissibility", MODULE_PATH)
checker = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(checker)


class ProjectionAdmissibilityTest(unittest.TestCase):
    start = datetime(2026, 12, 12, 11, tzinfo=timezone.utc)
    end = start + timedelta(hours=24)

    def events(
        self, *, omit_hour=None, incomplete_hour=None, missing_hour=None,
        vacuous_hour=None, legacy_hour=None,
    ):
        events = []
        for hour in range(24):
            if hour == missing_hour:
                continue
            run_id = f"run-{hour}"
            started = self.start + timedelta(hours=hour, minutes=5)
            events.append({
                "event": "start",
                "runId": run_id,
                "agent": "Rowan",
                "startedAt": checker.fmt_ts(started),
            })
            if hour == incomplete_hour:
                continue
            count = 1 if hour == omit_hour else 0
            complete = {
                "event": "complete",
                "runId": run_id,
                "agent": "Rowan",
                "startedAt": checker.fmt_ts(started),
                "completedAt": checker.fmt_ts(started + timedelta(minutes=10)),
                "omissionCount": count,
                "omittedTaskIds": ["task-a"] if count else [],
            }
            if hour != legacy_hour:
                complete["hydratedTaskCount"] = 0 if hour == vacuous_hour else 5
            events.append(complete)
        return events

    def test_clean_24_hour_window_is_admissible(self):
        artifact = checker.build_artifact(self.events(), self.start, self.end)
        self.assertTrue(artifact["admissible"])
        self.assertEqual(artifact["completedRunCount"], 24)
        self.assertEqual(artifact["omissionCountTotal"], 0)
        self.assertTrue(all(hour["admissible"] for hour in artifact["hours"]))

    def test_nonzero_omission_invalidates_its_hour(self):
        artifact = checker.build_artifact(self.events(omit_hour=7), self.start, self.end)
        self.assertFalse(artifact["admissible"])
        self.assertEqual(artifact["hours"][7]["maxOmissionCount"], 1)
        self.assertEqual(artifact["hours"][7]["omittedTaskIds"], ["task-a"])
        self.assertIn("max omission count 1", " ".join(artifact["reasons"]))

    def test_incomplete_pass_invalidates_its_hour(self):
        artifact = checker.build_artifact(self.events(incomplete_hour=3), self.start, self.end)
        self.assertFalse(artifact["admissible"])
        self.assertEqual(len(artifact["hours"][3]["incompleteRuns"]), 1)

    def test_hour_without_a_completed_pass_is_inadmissible(self):
        artifact = checker.build_artifact(self.events(missing_hour=11), self.start, self.end)
        self.assertFalse(artifact["admissible"])
        self.assertEqual(artifact["hours"][11]["completedRuns"], 0)
        self.assertIn("no completed projection pass", " ".join(artifact["reasons"]))

    def test_vacuous_completed_pass_does_not_cover_its_hour(self):
        artifact = checker.build_artifact(self.events(vacuous_hour=0), self.start, self.end)
        self.assertFalse(artifact["admissible"])
        self.assertEqual(artifact["hours"][0]["completedRuns"], 1)
        self.assertEqual(artifact["hours"][0]["nonVacuousRuns"], 0)
        self.assertEqual(artifact["hours"][0]["maxHydratedTaskCount"], 0)
        self.assertIn("non-zero hydrated task count", " ".join(artifact["reasons"]))

    def test_legacy_completed_pass_without_count_is_vacuous(self):
        artifact = checker.build_artifact(self.events(legacy_hour=0), self.start, self.end)
        self.assertFalse(artifact["admissible"])
        self.assertEqual(artifact["hours"][0]["nonVacuousRuns"], 0)

    def test_cli_writes_inadmissible_artifact_before_failing(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            ledger.write_text("\n".join(json.dumps(row) for row in self.events(omit_hour=1)) + "\n")
            out = Path(tmp) / "artifact.json"
            with patch(
                "sys.argv",
                [
                    str(MODULE_PATH),
                    "--from", checker.fmt_ts(self.start),
                    "--to", checker.fmt_ts(self.end),
                    "--ledger", str(ledger),
                    "--out", str(out),
                ],
            ):
                self.assertEqual(checker.main(), 1)
            self.assertFalse(json.loads(out.read_text())["admissible"])

    def test_cli_writes_evidence_artifact_for_malformed_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            ledger.write_text('{"event":"start"\n')
            out = Path(tmp) / "artifact.json"
            with patch(
                "sys.argv",
                [
                    str(MODULE_PATH),
                    "--from", checker.fmt_ts(self.start),
                    "--to", checker.fmt_ts(self.end),
                    "--ledger", str(ledger),
                    "--out", str(out),
                ],
            ):
                self.assertEqual(checker.main(), 1)
            artifact = json.loads(out.read_text())
            self.assertFalse(artifact["admissible"])
            self.assertTrue(artifact["evaluationError"])
            self.assertEqual(artifact["hours"], [])
            self.assertIn("invalid JSON on ledger line 1", artifact["reasons"][0])

    TORN_FRAGMENT = (
        '{"agent":"Rowan","completedAt":"2026-12-12T11:05:00.000000Z","event":"complete",'
        '"omissionCount":0,"omittedTaskIds":[],"runId":"run-torn","startedAt":"2026-12-12T11:05:00'
    )

    def torn_ledger(self, tmp, fragment=None):
        ledger = Path(tmp) / "ledger.jsonl"
        body = "\n".join(json.dumps(row) for row in self.events()) + "\n"
        ledger.write_text(body + (self.TORN_FRAGMENT if fragment is None else fragment))
        return ledger

    def test_torn_trailing_line_is_evidence_and_poisons_its_hour(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = self.torn_ledger(tmp)
            events, torn = checker.read_ledger(ledger)
            self.assertIsNotNone(torn)
            self.assertEqual(torn["reason"], "torn trailing write")
            self.assertEqual(torn["lineNumber"], 49)
            self.assertEqual(torn["recoveredTimestamp"], "2026-12-12T11:05:00.000000Z")
            artifact = checker.build_artifact(events, self.start, self.end, torn=torn)
            self.assertFalse(artifact["admissible"])
            self.assertFalse(artifact["hours"][0]["admissible"])
            self.assertTrue(artifact["hours"][0]["tornWrite"])
            self.assertIn("torn trailing ledger write", " ".join(artifact["reasons"]))
            self.assertEqual(artifact["tornWrite"]["lineNumber"], 49)

    def test_torn_trailing_line_without_a_timestamp_refuses_the_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = self.torn_ledger(tmp, fragment='{"event":"comp')
            events, torn = checker.read_ledger(ledger)
            self.assertIsNone(torn["recoveredTimestamp"])
            artifact = checker.build_artifact(events, self.start, self.end, torn=torn)
            self.assertFalse(artifact["admissible"])
            self.assertIn("cannot be attributed to an hour", " ".join(artifact["reasons"]))

    def test_cli_records_the_torn_write_and_refuses_the_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = self.torn_ledger(tmp)
            out = Path(tmp) / "artifact.json"
            with patch(
                "sys.argv",
                [
                    str(MODULE_PATH),
                    "--from", checker.fmt_ts(self.start),
                    "--to", checker.fmt_ts(self.end),
                    "--ledger", str(ledger),
                    "--out", str(out),
                ],
            ):
                self.assertEqual(checker.main(), 1)
            artifact = json.loads(out.read_text())
            self.assertFalse(artifact["admissible"])
            self.assertEqual(artifact["tornWrite"]["reason"], "torn trailing write")
            self.assertFalse(artifact["hours"][0]["admissible"])

    def test_repair_truncates_the_torn_line_and_keeps_the_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = self.torn_ledger(tmp)
            before = ledger.read_bytes()
            result = checker.repair_torn_ledger(ledger)
            self.assertTrue(result["repaired"])
            self.assertEqual(result["removedBytes"], len(before) - before.rfind(b"\n") - 1)
            backup = Path(result["backup"])
            self.assertTrue(backup.exists())
            self.assertEqual(backup.read_bytes(), before)
            self.assertTrue(ledger.read_bytes().endswith(b"\n"))
            events, torn = checker.read_ledger(ledger)
            self.assertIsNone(torn)
            self.assertEqual(len(events), 48)

    def test_repair_is_a_no_op_on_a_clean_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            body = "\n".join(json.dumps(row) for row in self.events()) + "\n"
            ledger.write_text(body)
            result = checker.repair_torn_ledger(ledger)
            self.assertFalse(result["repaired"])
            self.assertEqual(ledger.read_text(), body)
            self.assertEqual(list(Path(tmp).glob("*.bak")), [])

    def test_repair_refuses_to_truncate_a_ledger_that_grew(self):
        """A write that lands mid-repair must survive the repair, not be cut away."""
        with tempfile.TemporaryDirectory() as tmp:
            ledger = self.torn_ledger(tmp)
            size_before = ledger.stat().st_size
            original_write_bytes = Path.write_bytes
            state = {"grown": False}

            def write_backup_then_grow(self, data):
                original_write_bytes(self, data)
                if not state["grown"]:
                    state["grown"] = True
                    # A writer that does not take the lock appends to the
                    # ledger itself, between the backup write and the truncate.
                    with open(ledger, "ab") as handle:
                        handle.write(b'{"event":"complete","runId":"run-late"}\n')

            with patch.object(Path, "write_bytes", write_backup_then_grow):
                result = checker.repair_torn_ledger(ledger)

            self.assertFalse(result["repaired"])
            self.assertIn("grew", result["reason"])
            body = ledger.read_bytes()
            self.assertIn(b'"runId":"run-late"', body)
            self.assertIn(self.TORN_FRAGMENT.encode(), body)
            # The late write is glued to the tear (the tear had no newline), so
            # the ledger is deliberately left un-truncated and still needs a
            # repair -- what matters is that the new bytes were not cut away.
            self.assertGreaterEqual(len(body), size_before)
            self.assertTrue(result.get("backup"))

    def test_cli_repair_truncates_the_torn_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = self.torn_ledger(tmp)
            with patch(
                "sys.argv",
                [str(MODULE_PATH), "--ledger", str(ledger), "--repair"],
            ):
                self.assertEqual(checker.main(), 0)
            events, torn = checker.read_ledger(ledger)
            self.assertIsNone(torn)
            self.assertEqual(len(events), 48)


FILL_PATH = Path(__file__).parents[1] / "scripts" / "fill_record.py"
FILL_SPEC = importlib.util.spec_from_file_location("fill_record_projection_test", FILL_PATH)
fill_record = importlib.util.module_from_spec(FILL_SPEC)
assert FILL_SPEC.loader is not None
FILL_SPEC.loader.exec_module(fill_record)


class FillRecordProjectionAdmissibilityTest(unittest.TestCase):
    start = datetime(2026, 12, 12, 11, tzinfo=timezone.utc)
    end = start + timedelta(hours=24)

    def clean_artifact(self):
        return checker.build_artifact(
            ProjectionAdmissibilityTest().events(), self.start, self.end
        )

    def test_clean_artifact_is_accepted(self):
        artifact = self.clean_artifact()
        hours = fill_record.validate_projection_admissibility(
            artifact, checker.fmt_ts(self.start), checker.fmt_ts(self.end)
        )
        self.assertEqual(len(hours), 24)

    def test_nonzero_artifact_is_refused(self):
        artifact = checker.build_artifact(
            ProjectionAdmissibilityTest().events(omit_hour=4), self.start, self.end
        )
        with self.assertRaises(SystemExit):
            fill_record.validate_projection_admissibility(
                artifact, checker.fmt_ts(self.start), checker.fmt_ts(self.end)
            )

    def test_forged_vacuous_hour_is_refused_even_if_artifact_claims_admissible(self):
        artifact = self.clean_artifact()
        artifact["hours"][0]["nonVacuousRuns"] = 0
        artifact["hours"][0]["maxHydratedTaskCount"] = 0
        with self.assertRaises(SystemExit):
            fill_record.validate_projection_admissibility(
                artifact, checker.fmt_ts(self.start), checker.fmt_ts(self.end)
            )

    def test_record_contains_pending_projection_block(self):
        doc = (Path(__file__).parents[1] / "docs" / "ops" / "tasks-neon-egress-measurement.md").read_text()
        span = fill_record.projection_admissibility_span(doc)
        self.assertTrue(fill_record.is_pending(span.group("body")))


if __name__ == "__main__":
    unittest.main()
