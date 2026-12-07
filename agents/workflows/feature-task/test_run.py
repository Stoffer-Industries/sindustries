"""Tests for the feature-task workflow runner result classification.

Run from the repo root::

    python3 -m unittest agents.workflows.feature-task.test_run -v

or directly::

    python3 agents/workflows/feature-task/test_run.py -v

Regression intent: the runner lists the active tasks and then loads each one
by id. A task that is archived (soft-deleted) in that window answers
GET /tasks/:id with 404 - the single-task route filters `archivedAt: null` -
and the sweep then reported ok:false for the WHOLE run even though every other
task was processed cleanly (2026-12-07: 45 of 46 clean, one concurrent
archival, one failed run). An archived task is not a workflow failure; it is
a task that is no longer there.
"""

from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

_RUN_PATH = Path(__file__).resolve().parent / "run.py"
_spec = importlib.util.spec_from_file_location("feature_task_run", _RUN_PATH)
assert _spec is not None and _spec.loader is not None
run = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(run)


class ArchivedTaskTests(unittest.TestCase):
    def test_404_is_treated_as_archived(self):
        result = {
            "taskId": "020f423e-a18d-4435-98cb-664b655f675b",
            "returncode": 1,
            "error": (
                "load-task --task-id 020f423e-a18d-4435-98cb-664b655f675b -> "
                "https://tasks-api.sindustries.co.nz/api/v1/tasks/020f423e-a18d-4435-98cb-664b655f675b: "
                "status code 404"
            ),
        }
        self.assertTrue(run.is_task_archived_concurrently(result))

    def test_task_not_found_is_treated_as_archived(self):
        self.assertTrue(
            run.is_task_archived_concurrently(
                {"error": "TASK_NOT_FOUND: Task not found"}
            )
        )

    def test_other_failures_are_not_skips(self):
        for error in (
            "status code 401",
            "status code 500",
            "Could not parse feature-task JSON envelope: boom",
            "feature-task run failed",
        ):
            with self.subTest(error=error):
                self.assertFalse(
                    run.is_task_archived_concurrently({"error": error}), error
                )

    def test_a_result_without_an_error_is_not_a_skip(self):
        self.assertFalse(run.is_task_archived_concurrently({"returncode": 0}))


class PartitionResultsTests(unittest.TestCase):
    def test_archived_task_is_skipped_not_failed(self):
        results = [
            {"taskId": "clean-a", "returncode": 0},
            {"taskId": "archived-b", "returncode": 1, "error": "status code 404"},
            {"taskId": "broken-c", "returncode": 1, "error": "status code 500"},
        ]
        errors, skipped = run.partition_results(results)
        self.assertEqual([r["taskId"] for r in skipped], ["archived-b"])
        self.assertEqual([r["taskId"] for r in errors], ["broken-c"])

    def test_a_clean_sweep_produces_no_errors(self):
        errors, skipped = run.partition_results([{"taskId": "a", "returncode": 0}])
        self.assertEqual(errors, [])
        self.assertEqual(skipped, [])

    def test_every_result_is_either_an_error_or_a_skip(self):
        results = [
            {"taskId": "a", "returncode": 0},
            {"taskId": "b", "returncode": 1, "error": "status code 404"},
            {"taskId": "c", "returncode": 1, "error": "status code 500"},
        ]
        errors, skipped = run.partition_results(results)
        # The invariant is that no FAILING result is dropped: a failing result
        # is either reported as an error or as a skip, never silently lost.
        failing = [r for r in results if r.get("returncode") != 0 or r.get("error")]
        self.assertEqual(len(errors) + len(skipped), len(failing))


if __name__ == "__main__":
    unittest.main()