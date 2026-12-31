"""The queue hydrates through the compact projection BY DEFAULT (task 0e7a467f).

The projection route shipped behind an opt-in flag (``TASKS_QUEUE_PROJECTION=1``,
task f597a4a3) and no real fleet lane ever set it, so every heartbeat kept
paying the full comment-thread cost of the raw detail route. The default is
now ON and the rollback is an explicit ``TASKS_QUEUE_PROJECTION=0``.

These tests cover the flag contract and the route selection without a live
API: they patch the two client calls the queue makes.
"""

import contextlib
import importlib.util
import os
import pathlib
import unittest

MODULE_PATH = pathlib.Path(__file__).parents[1] / "scripts" / "agent_task_queue.py"
SPEC = importlib.util.spec_from_file_location("agent_task_queue", MODULE_PATH)
agent_task_queue = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(agent_task_queue)

PROJECTION_ENV = "TASKS_QUEUE_PROJECTION"


@contextlib.contextmanager
def _projection_env(value):
    """Set, or unset, the projection flag for the duration of the block."""
    previous = os.environ.get(PROJECTION_ENV)
    if value is None:
        os.environ.pop(PROJECTION_ENV, None)
    else:
        os.environ[PROJECTION_ENV] = value
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop(PROJECTION_ENV, None)
        else:
            os.environ[PROJECTION_ENV] = previous


class ProjectionDefaultTest(unittest.TestCase):
    def setUp(self):
        agent_task_queue._TASK_DETAIL_CACHE.clear()

    def tearDown(self):
        agent_task_queue._TASK_DETAIL_CACHE.clear()

    def test_unset_flag_enables_projection(self):
        with _projection_env(None):
            self.assertTrue(agent_task_queue._projection_enabled())

    def test_explicit_zero_opts_out_to_raw_detail(self):
        with _projection_env("0"):
            self.assertFalse(agent_task_queue._projection_enabled())

    def test_explicit_zero_with_whitespace_opts_out(self):
        with _projection_env(" 0 "):
            self.assertFalse(agent_task_queue._projection_enabled())

    def test_explicit_one_stays_compatible(self):
        with _projection_env("1"):
            self.assertTrue(agent_task_queue._projection_enabled())

    def test_task_detail_hydrates_projection_by_default(self):
        calls = {"projection": 0, "detail": 0}

        def fake_projection(task_id, base_url=None):
            calls["projection"] += 1
            return {"id": task_id, "status": "doing"}

        def fake_detail(task_id, base_url=None):
            calls["detail"] += 1
            return {"id": task_id, "status": "doing", "comments": []}

        original_projection = agent_task_queue.tasks_api_client.get_workflow_projection
        original_detail = agent_task_queue.tasks_api_client.get_task
        agent_task_queue.tasks_api_client.get_workflow_projection = fake_projection
        agent_task_queue.tasks_api_client.get_task = fake_detail
        try:
            with _projection_env(None):
                detail = agent_task_queue._task_detail("https://tasks.example/api/v1", "task-1")
        finally:
            agent_task_queue.tasks_api_client.get_workflow_projection = original_projection
            agent_task_queue.tasks_api_client.get_task = original_detail

        self.assertEqual(detail.get("id"), "task-1")
        self.assertEqual(calls, {"projection": 1, "detail": 0})

    def test_task_detail_uses_raw_detail_when_opted_out(self):
        calls = {"projection": 0, "detail": 0}

        def fake_projection(task_id, base_url=None):
            calls["projection"] += 1
            return {"id": task_id, "status": "doing"}

        def fake_detail(task_id, base_url=None):
            calls["detail"] += 1
            return {"id": task_id, "status": "doing", "comments": []}

        original_projection = agent_task_queue.tasks_api_client.get_workflow_projection
        original_detail = agent_task_queue.tasks_api_client.get_task
        agent_task_queue.tasks_api_client.get_workflow_projection = fake_projection
        agent_task_queue.tasks_api_client.get_task = fake_detail
        try:
            with _projection_env("0"):
                detail = agent_task_queue._task_detail("https://tasks.example/api/v1", "task-2")
        finally:
            agent_task_queue.tasks_api_client.get_workflow_projection = original_projection
            agent_task_queue.tasks_api_client.get_task = original_detail

        self.assertEqual(detail.get("id"), "task-2")
        self.assertEqual(calls, {"projection": 0, "detail": 1})


if __name__ == "__main__":
    unittest.main()
