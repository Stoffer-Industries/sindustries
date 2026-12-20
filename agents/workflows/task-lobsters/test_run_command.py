import importlib.util
import pathlib
import sys
import tempfile
import unittest

MODULE_PATH = pathlib.Path(__file__).with_name("run_command.py")
TASKS_API_DIR = pathlib.Path(__file__).resolve().parents[2] / "skills/ops/tasks-api"
sys.path.insert(0, str(TASKS_API_DIR))
SPEC = importlib.util.spec_from_file_location("run_command", MODULE_PATH)
run_command = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(run_command)


def envelope_output(action_taken, task_id="t1", title="Example", failures=None):
    item = {"actionTaken": action_taken, "task": {"id": task_id, "title": title}}
    if failures is not None:
        item["failures"] = failures
    return item


def feature_result(*outputs):
    return {"envelope": {"output": list(outputs)}}


class TallyFeatureGatesTests(unittest.TestCase):
    def test_known_action_taken_maps_to_label(self):
        feature_json = {
            "results": [
                feature_result(envelope_output("spec_check_blocked")),
                feature_result(envelope_output("spec_check_blocked_spec_drift")),
                feature_result(envelope_output("code_task_tech_design_check_blocked", task_id="tech1")),
            ]
        }
        counter, tech_design_blocked = run_command.tally_feature_gates(feature_json)
        self.assertEqual(counter["missing spec approval"], 1)
        self.assertEqual(counter["spec-drift"], 1)
        self.assertEqual(counter["missing tech-design"], 1)
        self.assertEqual([t["id"] for t in tech_design_blocked], ["tech1"])

    def test_ready_checks_blocked_splits_rowan_capacity_from_manual(self):
        feature_json = {
            "results": [
                feature_result(
                    envelope_output(
                        "code_task_ready_checks_blocked",
                        failures=["Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2)."],
                    )
                ),
                feature_result(
                    envelope_output(
                        "code_task_ready_checks_blocked",
                        failures=["Some other manual gate is not satisfied."],
                    )
                ),
            ]
        }
        counter, _ = run_command.tally_feature_gates(feature_json)
        self.assertEqual(counter["Rowan capacity"], 1)
        self.assertEqual(counter["manual blocks"], 1)

    def test_unknown_action_taken_falls_back_to_other_bucket(self):
        feature_json = {"results": [feature_result(envelope_output("some_new_gate"))]}
        counter, _ = run_command.tally_feature_gates(feature_json)
        self.assertEqual(counter["other (some_new_gate)"], 1)

    def test_no_output_items_yields_empty_counter(self):
        feature_json = {"results": [{"envelope": {}}, {"envelope": {"output": []}}]}
        counter, tech_design_blocked = run_command.tally_feature_gates(feature_json)
        self.assertEqual(len(counter), 0)
        self.assertEqual(tech_design_blocked, [])


class FormatGateSummaryTests(unittest.TestCase):
    def test_empty_counter(self):
        self.assertEqual(run_command.format_gate_summary({}), "no gate blockers")

    def test_mixes_multi_and_single_counts(self):
        from collections import Counter

        counter = Counter()
        counter["missing spec approval"] = 23
        counter["Rowan capacity"] = 23
        counter["manual blocks"] = 1
        counter["missing tech-design"] = 1
        text = run_command.format_gate_summary(counter)
        self.assertIn("23 missing spec approval", text)
        self.assertIn("23 Rowan capacity", text)
        self.assertIn("one each for manual blocks, and missing tech-design", text)

    def test_single_singleton_has_no_trailing_and(self):
        from collections import Counter

        counter = Counter()
        counter["missing tech-design"] = 1
        text = run_command.format_gate_summary(counter)
        self.assertEqual(text, "one each for missing tech-design")


class DetectSoftFailTests(unittest.TestCase):
    def test_detects_known_keyword(self):
        with tempfile.NamedTemporaryFile("w", suffix=".err", delete=False) as fh:
            fh.write("Traceback (most recent call last):\n")
            path = pathlib.Path(fh.name)
        try:
            self.assertEqual(run_command.detect_soft_fail(path), "traceback")
        finally:
            path.unlink()

    def test_clean_output_returns_none(self):
        with tempfile.NamedTemporaryFile("w", suffix=".err", delete=False) as fh:
            fh.write("nothing interesting here\n")
            path = pathlib.Path(fh.name)
        try:
            self.assertIsNone(run_command.detect_soft_fail(path))
        finally:
            path.unlink()

    def test_missing_file_returns_none(self):
        self.assertIsNone(run_command.detect_soft_fail(pathlib.Path("/tmp/does-not-exist-xyz.err")))


if __name__ == "__main__":
    unittest.main()
