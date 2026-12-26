import contextlib
import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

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

    def test_ignores_keywords_inside_mirrored_stdout(self):
        """A healthy run's mirrored stdout routinely contains these words
        as ordinary task prose -- scanning it would fire on every run."""
        with tempfile.NamedTemporaryFile("w", suffix=".err", delete=False) as fh:
            fh.write("[task-abc123:stdout] the task description mentions an error case\n")
            fh.write("[task-abc123:stdout] a test asserting a failed precondition\n")
            path = pathlib.Path(fh.name)
        try:
            self.assertIsNone(run_command.detect_soft_fail(path))
        finally:
            path.unlink()

    def test_detects_a_keyword_outside_the_mirrored_lines(self):
        """A genuine runner-level failure, alongside healthy mirrored
        stdout, must still be caught."""
        with tempfile.NamedTemporaryFile("w", suffix=".err", delete=False) as fh:
            fh.write("[task-abc123:stdout] ordinary task prose about an error\n")
            fh.write("Traceback (most recent call last):\n")
            path = pathlib.Path(fh.name)
        try:
            self.assertEqual(run_command.detect_soft_fail(path), "traceback")
        finally:
            path.unlink()


class WorkflowEnvTests(unittest.TestCase):
    def test_strips_matching_double_quotes(self):
        """Exercise the quote-stripping via a real temp HOME directory
        (simpler and less brittle than patching pathlib.Path.exists).

        Starts from a CLEARED os.environ: `workflow_env` uses `setdefault`
        so an already-set ambient var (the real host's VERCEL_TOKEN, say)
        correctly wins over the .env file -- which means testing against
        the real ambient environment is unreliable whenever the host
        happens to already have one of these keys set."""
        with tempfile.TemporaryDirectory() as home_dir:
            env_dir = pathlib.Path(home_dir) / ".openclaw"
            env_dir.mkdir()
            (env_dir / ".env").write_text(
                'VERCEL_TOKEN="abc123"\nno_proxy="localhost,127.0.0.1"\nTASKS_API_BASE_URL=http://localhost:4001/api/v1\n'
            )
            with patch.dict(os.environ, {"HOME": home_dir}, clear=True), \
                 patch.object(run_command.Path, "home", return_value=pathlib.Path(home_dir)):
                env = run_command.workflow_env()
        self.assertEqual(env["VERCEL_TOKEN"], "abc123")
        self.assertEqual(env["no_proxy"], "localhost,127.0.0.1")
        self.assertEqual(env["TASKS_API_BASE_URL"], "http://localhost:4001/api/v1")

    def test_defaults_openclaw_agent_id_to_quinn(self):
        with tempfile.TemporaryDirectory() as home_dir:
            with patch.dict(os.environ, {}, clear=True), \
                 patch.object(run_command.Path, "home", return_value=pathlib.Path(home_dir)):
                env = run_command.workflow_env()
        self.assertEqual(env["OPENCLAW_AGENT_ID"], "quinn")

    def test_does_not_override_an_existing_agent_id(self):
        with tempfile.TemporaryDirectory() as home_dir:
            with patch.dict(os.environ, {"OPENCLAW_AGENT_ID": "rowan"}, clear=True), \
                 patch.object(run_command.Path, "home", return_value=pathlib.Path(home_dir)):
                env = run_command.workflow_env()
        self.assertEqual(env["OPENCLAW_AGENT_ID"], "rowan")


class RowanCapacityTests(unittest.TestCase):
    def test_full_capacity_when_rowan_has_no_doing_tasks(self):
        with patch.object(run_command, "api_request", return_value={"data": []}):
            self.assertEqual(run_command.rowan_capacity("http://x"), 2)

    def test_remaining_capacity_when_rowan_has_one_doing_task(self):
        with patch.object(run_command, "api_request", return_value={"data": [{}]}):
            self.assertEqual(run_command.rowan_capacity("http://x"), 1)

    def test_zero_capacity_at_the_limit(self):
        with patch.object(run_command, "api_request", return_value={"data": [{}, {}]}):
            self.assertEqual(run_command.rowan_capacity("http://x"), 0)

    def test_never_negative_when_over_the_limit(self):
        """A transient race (a task moved to doing between reads) must not
        produce a negative capacity the caller could misinterpret."""
        with patch.object(run_command, "api_request", return_value={"data": [{}, {}, {}]}):
            self.assertEqual(run_command.rowan_capacity("http://x"), 0)


class LaunchAgentTurnTests(unittest.TestCase):
    """The turn-launching helper must never block the cron and must
    degrade loudly (not crash) when the launch itself fails."""

    def test_launches_detached_and_returns_true(self):
        with patch.object(run_command.subprocess, "Popen") as mock_popen:
            result = run_command._launch_agent_turn(["openclaw", "agent"], "test turn")
        self.assertTrue(result)
        mock_popen.assert_called_once()
        _, kwargs = mock_popen.call_args
        self.assertTrue(kwargs.get("start_new_session"))
        self.assertEqual(kwargs.get("stdout"), run_command.subprocess.DEVNULL)
        self.assertEqual(kwargs.get("stderr"), run_command.subprocess.DEVNULL)

    def test_does_not_pass_a_python_level_timeout(self):
        """A Python-side timeout on a background Popen launch would be
        meaningless (Popen does not wait), and TimeoutExpired is a run()-
        only exception -- the absence of a timeout kwarg is itself the
        fix for the previously-unhandled TimeoutExpired."""
        with patch.object(run_command.subprocess, "Popen") as mock_popen:
            run_command._launch_agent_turn(["openclaw", "agent"], "test turn")
        _, kwargs = mock_popen.call_args
        self.assertNotIn("timeout", kwargs)

    def test_missing_binary_is_caught_not_raised(self):
        with patch.object(
            run_command.subprocess, "Popen", side_effect=OSError("no such file")
        ):
            result = run_command._launch_agent_turn(["openclaw", "agent"], "test turn")
        self.assertFalse(result)

    def test_kick_off_rowan_tech_design_uses_a_dedicated_session_key(self):
        with patch.object(run_command, "_launch_agent_turn", return_value=True) as mock_launch:
            run_command.kick_off_rowan_tech_design({"id": "task-xyz", "title": "Example"})
        args, _ = mock_launch.call_args
        cmd = args[0]
        self.assertIn("--session-key", cmd)
        session_key = cmd[cmd.index("--session-key") + 1]
        self.assertEqual(session_key, "agent:rowan:cron:task-lobsters-tech-design-task-xyz")
        self.assertNotEqual(session_key, "agent:rowan:main")


class RouteTechDesignAttentionToQuinnTests(unittest.TestCase):
    def test_adds_quinn_and_posts_an_audit_comment_when_no_owner(self):
        calls = []

        def fake_api_request(method, base_url, path, payload=None, **kwargs):
            calls.append((method, path, payload))
            if path.endswith("/tasks/task-1"):
                return {"data": {"attentionOwners": []}}
            return {"data": {}}

        with patch.object(run_command, "api_request", side_effect=fake_api_request), \
             patch.object(run_command, "reconcile_attention_owners") as mock_reconcile:
            run_command.route_tech_design_attention_to_quinn({"id": "task-1"}, "http://x")

        mock_reconcile.assert_called_once()
        reconcile_args, _ = mock_reconcile.call_args
        self.assertEqual(reconcile_args[1], ["Quinn"])
        comment_calls = [c for c in calls if c[1].endswith("/comments")]
        self.assertEqual(len(comment_calls), 1)
        self.assertIn("Quinn", comment_calls[0][2]["text"])

    def test_skips_when_quinn_is_already_an_owner(self):
        def fake_api_request(method, base_url, path, payload=None, **kwargs):
            if path.endswith("/tasks/task-1"):
                return {"data": {"attentionOwners": ["Quinn"]}}
            return {"data": {}}

        with patch.object(run_command, "api_request", side_effect=fake_api_request), \
             patch.object(run_command, "reconcile_attention_owners") as mock_reconcile:
            run_command.route_tech_design_attention_to_quinn({"id": "task-1"}, "http://x")

        mock_reconcile.assert_not_called()

    def test_does_not_skip_for_an_unrelated_stale_owner(self):
        """A stale Ivy/Lox row from an unrelated gate must not silently
        block the tech-design handoff to Quinn forever."""
        calls = []

        def fake_api_request(method, base_url, path, payload=None, **kwargs):
            calls.append((method, path, payload))
            if path.endswith("/tasks/task-1"):
                return {"data": {"attentionOwners": ["Ivy"]}}
            return {"data": {}}

        with patch.object(run_command, "api_request", side_effect=fake_api_request), \
             patch.object(run_command, "reconcile_attention_owners") as mock_reconcile:
            run_command.route_tech_design_attention_to_quinn({"id": "task-1"}, "http://x")

        mock_reconcile.assert_called_once()
        comment_calls = [c for c in calls if c[1].endswith("/comments")]
        self.assertEqual(len(comment_calls), 1)

    def test_quinn_is_placed_first_ahead_of_an_existing_unrelated_owner(self):
        """Regression test: Quinn must land at POSITION 0 -- the
        attention-owner stack's "current actionable owner" slot -- not
        behind Ivy's unrelated, possibly-stale row. Appending Quinn after
        an existing owner would leave the tech-design handoff sitting in
        the stack but never actually actionable, because Ivy's row (not
        Quinn's) would be the one at position 0."""
        def fake_api_request(method, base_url, path, payload=None, **kwargs):
            if path.endswith("/tasks/task-1"):
                return {"data": {"attentionOwners": ["Ivy"]}}
            return {"data": {}}

        with patch.object(run_command, "api_request", side_effect=fake_api_request), \
             patch.object(run_command, "reconcile_attention_owners") as mock_reconcile:
            run_command.route_tech_design_attention_to_quinn({"id": "task-1"}, "http://x")

        reconcile_args, _ = mock_reconcile.call_args
        task_id, ordered_owners, note = reconcile_args[0], reconcile_args[1], reconcile_args[2]
        self.assertEqual(task_id, "task-1")
        self.assertEqual(ordered_owners, ["Quinn", "Ivy"])
        self.assertEqual(ordered_owners[0], "Quinn", "Quinn must be position 0, not appended behind Ivy")
        self.assertIn("Ivy", ordered_owners, "the existing, still-live owner must be preserved, not dropped")
        self.assertTrue(note)

    def test_quinn_is_placed_first_ahead_of_multiple_existing_owners(self):
        """The same guarantee holds with more than one existing owner:
        Quinn leads, and every existing owner is preserved in its
        original relative order behind her."""
        def fake_api_request(method, base_url, path, payload=None, **kwargs):
            if path.endswith("/tasks/task-1"):
                return {"data": {"attentionOwners": ["Ivy", "Lox"]}}
            return {"data": {}}

        with patch.object(run_command, "api_request", side_effect=fake_api_request), \
             patch.object(run_command, "reconcile_attention_owners") as mock_reconcile:
            run_command.route_tech_design_attention_to_quinn({"id": "task-1"}, "http://x")

        reconcile_args, _ = mock_reconcile.call_args
        self.assertEqual(reconcile_args[1], ["Quinn", "Ivy", "Lox"])

    def test_quinn_present_but_not_first_is_reconciled_to_front(self):
        """Regression test (Rowan re-review): the early-return guard must
        check Quinn is SPECIFICALLY at position 0, not merely present
        anywhere in the stack. A stack like ["Ivy", "Quinn"] -- Quinn
        appended behind an unrelated owner by some earlier, buggier write
        -- must be reconciled so Quinn becomes actionable at position 0,
        not returned early and left inert at position 1."""
        def fake_api_request(method, base_url, path, payload=None, **kwargs):
            if path.endswith("/tasks/task-1"):
                return {"data": {"attentionOwners": ["Ivy", "Quinn"]}}
            return {"data": {}}

        with patch.object(run_command, "api_request", side_effect=fake_api_request), \
             patch.object(run_command, "reconcile_attention_owners") as mock_reconcile:
            run_command.route_tech_design_attention_to_quinn({"id": "task-1"}, "http://x")

        mock_reconcile.assert_called_once()
        reconcile_args, _ = mock_reconcile.call_args
        ordered_owners = reconcile_args[1]
        self.assertEqual(ordered_owners, ["Quinn", "Ivy"])
        self.assertEqual(ordered_owners[0], "Quinn", "Quinn must be reconciled to position 0, not left inert behind Ivy")


class RowanCapacityRegexTests(unittest.TestCase):
    """The regex is the single point of coupling to lobster_state.rs's
    prose; pin the exact live sentence shape rather than a loose
    substring."""

    def test_matches_the_live_sentence_shape(self):
        text = "Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2)."
        self.assertIsNotNone(run_command._ROWAN_CAPACITY_RE.search(text))

    def test_matches_regardless_of_the_count_or_limit_value(self):
        text = "Implementer `Rowan` already has 5 active task(s) in `doing` (limit 3)."
        self.assertIsNotNone(run_command._ROWAN_CAPACITY_RE.search(text))

    def test_an_unrelated_manual_block_does_not_match(self):
        text = "Some other manual gate is not satisfied."
        self.assertIsNone(run_command._ROWAN_CAPACITY_RE.search(text))


class MainCallSiteTests(unittest.TestCase):
    """AC6 (second half): the suite must FAIL when main() stops calling a
    covered function.

    Every other test in this file exercises a function DIRECTLY, which is
    exactly why the original PR shipped green while main() never called
    detect_soft_fail -- a test that calls a function is not a test that the
    function is USED. These tests drive main() itself (both lobster captures
    and every side-effecting call mocked out) and assert that the covered
    function was actually called, so unwiring one fails the suite."""

    def _drive_main(self, feature_json=None, content_json=None, soft_fail=None, capacity=0):
        """Run main() with the two lobster captures faked and the network out.

        Returns (exit_code, detect_mock, notify_mock, capacity_mock,
        launch_mock, route_mock)."""
        if feature_json is None:
            feature_json = {"ok": True, "results": []}
        if content_json is None:
            content_json = {"ok": True, "results": []}

        def fake_run_capture(cmd, out_path, err_path, env):
            payload = feature_json if out_path.name == "feature.json" else content_json
            out_path.write_text(json.dumps(payload))
            err_path.write_text("")
            return 0

        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(run_command, "OUT_DIR", pathlib.Path(tmp)), \
                 patch.object(run_command, "workflow_env", return_value={"TASKS_API_BASE_URL": "http://x"}), \
                 patch.object(run_command, "run_capture", side_effect=fake_run_capture), \
                 patch.object(run_command, "detect_soft_fail", return_value=soft_fail) as mock_detect, \
                 patch.object(run_command, "notify_lox") as mock_notify, \
                 patch.object(run_command, "rowan_capacity", return_value=capacity) as mock_capacity, \
                 patch.object(run_command, "kick_off_rowan_tech_design", return_value=True) as mock_launch, \
                 patch.object(run_command, "route_tech_design_attention_to_quinn") as mock_route, \
                 contextlib.redirect_stdout(io.StringIO()):
                exit_code = run_command.main()
        return exit_code, mock_detect, mock_notify, mock_capacity, mock_launch, mock_route

    def test_main_calls_detect_soft_fail_on_both_captures(self):
        """The soft-fail check must be WIRED INTO main(), not merely defined:
        removing the call leaves the runner blind to a genuine failure."""
        exit_code, mock_detect, _notify, _capacity, _launch, _route = self._drive_main()
        self.assertEqual(exit_code, 0)
        self.assertEqual(mock_detect.call_count, 2)
        scanned = [call.args[0].name for call in mock_detect.call_args_list]
        self.assertEqual(scanned, ["feature.err", "content.err"])

    def test_main_escalates_a_detected_soft_failure_to_lox(self):
        """A detected soft failure must reach the soft-fail target and fail the
        run -- the reason detect_soft_fail is called at all."""
        exit_code, _detect, mock_notify, _capacity, _launch, _route = self._drive_main(soft_fail="traceback")
        self.assertEqual(exit_code, 1)
        mock_notify.assert_called_once()
        self.assertIn("soft-fail=traceback", mock_notify.call_args.args[0])

    def test_main_computes_capacity_once_and_starts_at_most_that_many_turns(self):
        """Capacity is computed ONCE and decremented per turn started, so N
        blocked tasks cannot start more turns than Rowan has room for."""
        feature_json = {
            "ok": True,
            "results": [
                feature_result(
                    envelope_output("code_task_tech_design_check_blocked", task_id="tech1"),
                    envelope_output("code_task_tech_design_check_blocked", task_id="tech2"),
                )
            ],
        }
        _exit, _detect, _notify, mock_capacity, mock_launch, mock_route = self._drive_main(
            feature_json=feature_json, capacity=1
        )
        mock_capacity.assert_called_once()
        self.assertEqual(mock_launch.call_count, 1)
        self.assertEqual(mock_route.call_count, 1)


if __name__ == "__main__":
    unittest.main()
