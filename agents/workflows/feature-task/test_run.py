"""Tests for the feature-task workflow runner result classification.

Run directly::

    python3 agents/workflows/feature-task/test_run.py -v

(The module-path form `python3 -m unittest
agents.workflows.feature-task.test_run` is not valid - `feature-task`
contains a hyphen, which Python module paths cannot - so only the direct
form above works; CI uses `unittest discover`, which does the same thing
without needing either path.)

Regression intent: the runner lists the active tasks and then loads each one
by id. A task that is archived (soft-deleted) in that window answers
GET /tasks/:id with 404 - the single-task route filters `archivedAt: null` -
and the sweep then reported ok:false for the WHOLE run even though every other
task was processed cleanly (2026-12-07: 45 of 46 clean, one concurrent
archival, one failed run). An archived task is not a workflow failure; it is
a task that is no longer there.

The two fixture error strings below are live-reproduced text, not invented
examples - see the comment above `TASK_ARCHIVED_MARKER` in run.py for the
exact commands and code paths each one comes from.
"""

from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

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
        # Verbatim stderr from a live `load-task` run against a nonexistent
        # task id (2026-12-08): `api_get`'s bare `ureq::Request::call()`
        # surfaces ureq's own message, never routed through the structured
        # `ApiStatusError` path.
        result = {
            "taskId": "020f423e-a18d-4435-98cb-664b655f675b",
            "returncode": 1,
            "error": (
                "https://tasks-api.sindustries.co.nz/api/v1/tasks/"
                "020f423e-a18d-4435-98cb-664b655f675b: status code 404"
            ),
        }
        self.assertTrue(run.is_task_archived_concurrently(result))

    def test_task_not_found_is_treated_as_archived(self):
        # Shape produced when a LATER stage writes against the same task
        # (e.g. `add_comment`) after it was archived: `handle_api_result`'s
        # `api_status_error` reads the API's `{"error":{"code":
        # "TASK_NOT_FOUND", ...}}` body, `ApiStatusError::Display` renders
        # it as `API returned 404 TASK_NOT_FOUND: ...`, and anyhow's Debug
        # chain (what `fn main` prints) keeps that text in stderr.
        self.assertTrue(
            run.is_task_archived_concurrently(
                {"error": "API returned 404 TASK_NOT_FOUND: Task not found"}
            )
        )

    def test_bare_task_not_found_without_404_is_not_a_skip(self):
        # The marker requires `404` immediately before `TASK_NOT_FOUND`, not
        # a bare `\bTASK_NOT_FOUND\b` match anywhere in stderr - an
        # unrelated mention of the code (e.g. quoted from a different
        # task's error inside a longer message) must not be mistaken for
        # THIS task's own archival.
        self.assertFalse(
            run.is_task_archived_concurrently(
                {"error": "unexpected content near TASK_NOT_FOUND in log line"}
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


class FeatureTaskBaseUrlGuardTests(unittest.TestCase):
    """The feature-task runner must fail closed on an EXPLICIT --base-url
    before any network call, and the message must name the flag the operator
    actually passed.

    Delete-the-line check: delete `validate_base_url(...)` from run.py's main()
    and this test FAILS, because the stubs below raise instead of the guard.
    """

    def _run_with_base_url(self, value: str) -> str:
        # Both stubs sit behind the guard in main(); if the guard is gone the
        # runner reaches them and the test fails.
        with patch.object(sys, "argv", ["run.py", "--base-url", value]), patch.object(
            run,
            "run_brain_spec_approval_reconciliation",
            side_effect=AssertionError("network reached"),
        ), patch.object(
            run,
            "discover_tasks",
            side_effect=AssertionError("network reached"),
        ):
            with self.assertRaises(SystemExit) as caught:
                run.main()
        return str(caught.exception)

    def test_an_explicit_placeholder_base_url_is_rejected_with_its_own_message(self):
        message = self._run_with_base_url("${tasks_api_base_url}")
        self.assertIn("UNEXPANDED PLACEHOLDER", message)
        # The operator passed a flag, not an env var: the message names the
        # flag, not ~/.openclaw/.env.
        self.assertIn("--base-url", message)
        self.assertNotIn("unknown url type", message)

    def test_an_explicit_non_http_base_url_is_rejected_with_its_own_message(self):
        message = self._run_with_base_url("ftp://tasks-api.invalid")
        self.assertIn("not an http(s) URL", message)
        self.assertIn("--base-url", message)


if __name__ == "__main__":
    unittest.main()
