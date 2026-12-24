"""Focused test for the AC2 migration of `check_off_quinn_acs.py`.

The script only needs the task `description`, so it must read it from the
compact workflow projection instead of the raw detail route (which
unconditionally loads and returns the full comment thread).

The cases are `unittest.TestCase` subclasses on purpose: CI collects this
directory with `python -m unittest discover -s agents/workflows/content-tasks/tests
-p 'test_*.py'`, and unittest's loader only collects `TestCase` subclasses.
Plain `def test_*` functions are silently NOT collected, which would leave
this file contributing zero tests to CI while still looking green locally
under pytest.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import check_off_quinn_acs  # noqa: E402


class FetchTaskDescriptionTest(unittest.TestCase):
    def test_description_read_uses_the_projection_route_only(self):
        with patch.object(
            check_off_quinn_acs, "get_workflow_projection", return_value={"description": "hello"}
        ) as projection, patch.object(
            check_off_quinn_acs,
            "get_task",
            side_effect=AssertionError("raw detail route must not be used"),
        ) as detail:
            description = check_off_quinn_acs.fetch_task_description("task-1")

        self.assertEqual("hello", description)
        projection.assert_called_once()
        detail.assert_not_called()

    def test_description_read_falls_back_to_the_detail_route_when_the_projection_fails(self):
        with patch.object(
            check_off_quinn_acs, "get_workflow_projection", side_effect=RuntimeError("404 archived")
        ), patch.object(
            check_off_quinn_acs, "get_task", return_value={"description": "from detail"}
        ) as detail:
            description = check_off_quinn_acs.fetch_task_description("task-1")

        self.assertEqual("from detail", description)
        detail.assert_called_once()

    def test_description_read_does_not_re_read_the_detail_route_when_the_projection_answered(self):
        # A projection that answered without a `description` must not trigger a
        # second (expensive) read - the projection is the source of truth here.
        with patch.object(
            check_off_quinn_acs, "get_workflow_projection", return_value={"id": "task-1"}
        ), patch.object(
            check_off_quinn_acs,
            "get_task",
            side_effect=AssertionError("raw detail route must not be used"),
        ) as detail:
            description = check_off_quinn_acs.fetch_task_description("task-1")

        self.assertEqual("", description)
        detail.assert_not_called()


class MainTest(unittest.TestCase):
    def setUp(self):
        self._argv = sys.argv
        sys.argv = ["check_off_quinn_acs.py", "--task-id", "task-1"]

    def tearDown(self):
        sys.argv = self._argv

    def test_main_marks_quinn_acs_from_the_projected_description(self):
        with patch.object(
            check_off_quinn_acs,
            "get_workflow_projection",
            return_value={"description": "## Quinn can execute\n- [ ] AC1: do the thing"},
        ), patch.object(
            check_off_quinn_acs,
            "mark_quinn_acs_done",
            return_value="## Quinn can execute\n- [x] AC1: do the thing",
        ) as mark:
            exit_code = check_off_quinn_acs.main()

        self.assertEqual(0, exit_code)
        self.assertEqual("task-1", mark.call_args.args[0])
        self.assertIn("AC1", mark.call_args.args[1])


if __name__ == "__main__":
    unittest.main()
