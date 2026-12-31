"""The queue must FAIL loudly when a filtered task read was PARTIAL.

The unified queue is the highest-blast-radius consumer of the task read --
it is what every agent's heartbeat runs. A bounded read (page budget
exhausted, or a repeated cursor / no-progress page) means the population
was NOT read to exhaustion, so the board the queue prints is partial.

Before this contract, the queue printed that partial board and exited 0.
A caller that checked only the exit code consumed a partial population as
the whole board -- the exact disease the completeness contract exists to
end. The contract is now: non-zero exit PLUS the census, and never a raw
traceback.

See Quinn's review of 2026-12-23T23:51:05Z on PR #1314.
"""

import contextlib
import importlib.util
import io
import json
import pathlib
import sys
import unittest
from unittest.mock import patch

MODULE_PATH = pathlib.Path(__file__).parents[1] / "scripts" / "agent_task_queue.py"
SPEC = importlib.util.spec_from_file_location("agent_task_queue", MODULE_PATH)
agent_task_queue = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(agent_task_queue)


BOUNDED_CENSUS = {
    "read": "assignee",
    "rowsRead": 100,
    "populationTasks": 100,
    "returnedTasks": 100,
    "distinctTasks": 100,
    "pagesRead": 50,
    "exhausted": False,
    "bounded": True,
    "filter": "assignee=Rowan&limit=50",
    "statusFilter": "open,ready,doing,acceptance",
    "statusFilterApplied": "server",
    "truncated": False,
}


class _FakeCredentials:
    source = "test"
    reason = "test"


def _run_main(argv):
    """Run the queue's main() with every network read stubbed out."""
    out = io.StringIO()
    err = io.StringIO()
    exit_code = 0
    envelope = None
    with contextlib.ExitStack() as stack:
        stack.enter_context(patch.object(sys, "argv", ["agent_task_queue.py"] + argv))
        stack.enter_context(patch.object(agent_task_queue, "_append_projection_ledger", lambda *a, **k: None))
        stack.enter_context(patch.object(agent_task_queue, "_is_identity_provisioned", lambda *a, **k: True))
        stack.enter_context(
            patch.object(agent_task_queue, "_resolve_github_credentials", lambda *a, **k: _FakeCredentials())
        )
        stack.enter_context(patch.object(agent_task_queue, "fetch_github_prs", lambda *a, **k: []))
        stack.enter_context(patch.object(agent_task_queue, "fetch_linked_delivery_prs", lambda *a, **k: {}))
        stack.enter_context(patch.object(agent_task_queue, "fetch_attention_owner_tasks", lambda *a, **k: []))
        stack.enter_context(patch.object(agent_task_queue, "fetch_workflow_gate_owner_tasks", lambda *a, **k: []))
        stack.enter_context(patch.object(agent_task_queue, "_repo_coverage_rows", lambda *a, **k: []))
        stack.enter_context(
            patch.object(
                agent_task_queue,
                "build_work_queue",
                lambda *a, **k: {
                    "actionableTaskCount": 0,
                    "tasks": [],
                    "unclassified": [],
                    "techDesignApprovals": [],
                    "reviewRequests": [],
                    "authoredPrConflicts": [],
                    "authoredPrFeedback": [],
                    "mergeCandidates": [],
                    "authoredDraftPrs": [],
                    "attentionPages": [],
                    "workflowGateTasks": [],
                },
            )
        )
        stack.enter_context(contextlib.redirect_stdout(out))
        stack.enter_context(contextlib.redirect_stderr(err))
        try:
            agent_task_queue.main()
        except SystemExit as exc:
            exit_code = exc.code
    stdout = out.getvalue()
    try:
        envelope = json.loads(stdout)
    except ValueError:
        envelope = None
    return exit_code, stdout, err.getvalue(), envelope


class QueueBoundedReadFailureTest(unittest.TestCase):
    def test_a_bounded_read_fails_the_queue_with_the_census(self):
        def fake_fetch_agent_tasks(assignee, base_url=None):
            agent_task_queue._READ_COMPLETENESS.append(dict(BOUNDED_CENSUS))
            return []

        with patch.object(agent_task_queue, "fetch_agent_tasks", fake_fetch_agent_tasks):
            exit_code, stdout, stderr, envelope = _run_main(["--assignee", "Rowan", "--json"])

        self.assertEqual(exit_code, 2, "a partial board must not exit 0")
        self.assertIn("INCOMPLETE", stderr)
        self.assertIn("bounded", stderr)
        # The census travels in the envelope too, so a caller that reads
        # stdout can tell WHAT was partial and not only THAT it was.
        self.assertIsNotNone(envelope)
        self.assertTrue(envelope["taskReadDegraded"]["reads"][0]["bounded"])
        self.assertEqual(envelope["readCompleteness"][0]["pagesRead"], 50)
        self.assertNotIn("Traceback", stderr)

    def test_a_raising_strict_read_fails_the_queue_without_a_traceback(self):
        def boom(assignee, base_url=None):
            raise agent_task_queue.tasks_api_client.TaskReadBudgetExceeded(
                "filtered task read was PARTIAL and cannot be returned as a complete population: "
                '{"rowsRead": 100, "bounded": true}'
            )

        with patch.object(agent_task_queue, "fetch_agent_tasks", boom):
            exit_code, _stdout, stderr, _envelope = _run_main(["--assignee", "Rowan", "--json"])

        self.assertEqual(exit_code, 2)
        self.assertIn("INCOMPLETE", stderr)
        self.assertIn("PARTIAL", stderr)
        self.assertNotIn("Traceback", stderr)

    def test_a_complete_read_still_exits_zero(self):
        with patch.object(agent_task_queue, "fetch_agent_tasks", lambda *a, **k: []):
            exit_code, _stdout, stderr, envelope = _run_main(["--assignee", "Rowan", "--json"])

        self.assertEqual(exit_code, 0)
        self.assertNotIn("INCOMPLETE", stderr)
        self.assertIsNotNone(envelope)
        self.assertNotIn("taskReadDegraded", envelope)

    def test_fail_bounded_read_reports_the_census_on_stderr(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            with self.assertRaises(SystemExit) as caught:
                agent_task_queue._fail_bounded_read('{"bounded": true}')
        self.assertEqual(caught.exception.code, 2)
        self.assertIn('{"bounded": true}', err.getvalue())


if __name__ == "__main__":
    unittest.main()
