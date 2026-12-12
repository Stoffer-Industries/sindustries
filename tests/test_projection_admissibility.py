import importlib.util
import json
import tempfile
import unittest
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

    def events(self, *, omit_hour=None, incomplete_hour=None, missing_hour=None):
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
            events.append({
                "event": "complete",
                "runId": run_id,
                "agent": "Rowan",
                "startedAt": checker.fmt_ts(started),
                "completedAt": checker.fmt_ts(started + timedelta(minutes=10)),
                "omissionCount": count,
                "omittedTaskIds": ["task-a"] if count else [],
            })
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

    def test_cli_writes_inadmissible_artifact_before_failing(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            ledger.write_text("\n".join(json.dumps(row) for row in self.events(omit_hour=1)) + "\n")
            out = Path(tmp) / "artifact.json"
            with unittest.mock.patch(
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


if __name__ == "__main__":
    unittest.main()
