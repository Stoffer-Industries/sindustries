"""Regression tests for the attention-page shadowing fix (task 58e5523b).

A task whose assignee is ALSO its top attention owner used to be dropped
from that lane's ``attentionPages``: the assignee bucket seeded ``seen_ids``
and every attention-owned task already in that set was skipped. For a lane
whose only route into work is the attention-page surface (Lox has no
task-candidate unit) such a task was invisible - no page, no top candidate,
no notification.

The task is carried in BOTH surfaces now, and the lane's unified queue
carries it once, as the attention page, so it can become the top candidate.
"""

import importlib.util
import pathlib
import unittest

MODULE_PATH = pathlib.Path(__file__).parents[1] / "scripts" / "agent_task_queue.py"
SPEC = importlib.util.spec_from_file_location("agent_task_queue", MODULE_PATH)
agent_task_queue = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(agent_task_queue)

build_work_queue = agent_task_queue.build_work_queue


def _task(
    task_id: str,
    *,
    assignee: str,
    attention_owners: list[str],
    title: str = "Route the attention page for the same agent",
    status: str = "doing",
    priority: str = "high",
) -> dict:
    return {
        "id": task_id,
        "title": title,
        "taskType": "code",
        "status": status,
        "priority": priority,
        "assignee": assignee,
        "attentionOwners": list(attention_owners),
    }


class AttentionPageShadowingTest(unittest.TestCase):
    def test_task_that_is_both_assignee_and_attention_owner_is_still_paged(self):
        task = _task("58e5523b-0000", assignee="Lox", attention_owners=["Lox"])
        queue = build_work_queue(
            [task],
            agent="Lox",
            attention_owner="Lox",
            attention_owner_tasks=[task],
        )

        pages = queue["attentionPages"]
        self.assertEqual([page["id"] for page in pages], ["58e5523b-0000"])
        page = pages[0]
        self.assertEqual(page["kind"], "attentionPage")
        self.assertTrue(page["actionable"])
        self.assertEqual(page["classification"], "ACTIONABLE")
        self.assertEqual(page["reason"], "top attention owner is Lox")
        self.assertEqual(page["topAttentionOwner"], "Lox")

        # The task is NOT removed from the assignee bucket - it is carried in
        # both surfaces.
        self.assertEqual([item["id"] for item in queue["tasks"]], ["58e5523b-0000"])

        # ... and it is the lane's unified top candidate.
        top = queue["topCandidate"]
        self.assertIsNotNone(top)
        self.assertEqual(top["kind"], "attentionPage")
        self.assertEqual(top["id"], "58e5523b-0000")
        self.assertEqual(top["reason"], "top attention owner is Lox")

        # The unified queue carries the task once, not twice.
        ids = [item.get("id") for item in queue["queue"]]
        self.assertEqual(ids.count("58e5523b-0000"), 1)

        # An attention page is not counted as an assignee-bucket actionable
        # task, so actionableTaskCount semantics are unchanged.
        self.assertEqual(queue["actionableTaskCount"], 1)

    def test_task_owned_by_another_agent_does_not_leak_into_this_lane(self):
        task = _task("aaaa1111-0000", assignee="Rowan", attention_owners=["Ash"])
        queue = build_work_queue(
            [task],
            agent="Rowan",
            attention_owner="Rowan",
            attention_owner_tasks=[task],
        )
        self.assertEqual(queue["attentionPages"], [])
        self.assertEqual([page["id"] for page in queue["attentionPages"]], [])

    def test_attention_page_owner_match_is_case_insensitive(self):
        task = _task("bbbb2222-0000", assignee="lox", attention_owners=["Lox"])
        queue = build_work_queue(
            [task],
            agent="Lox",
            attention_owner="lox",
            attention_owner_tasks=[task],
        )
        self.assertEqual([page["id"] for page in queue["attentionPages"]], ["bbbb2222-0000"])


if __name__ == "__main__":
    unittest.main()
