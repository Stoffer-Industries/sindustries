import importlib.util
import pathlib
import sys
import unittest
from unittest.mock import patch

SCRIPTS = pathlib.Path(__file__).parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
SPEC = importlib.util.spec_from_file_location("capacity_transition", SCRIPTS / "capacity_transition.py")
capacity_transition = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(capacity_transition)


def content_task(task_id, attention_owners=None):
    return {
        "id": task_id,
        "assignee": "Ivy",
        "taskType": "content",
        "blocked": False,
        "dependencyBlocked": False,
        "attentionOwners": attention_owners or [],
    }


class CapacityAttentionOwnersTest(unittest.TestCase):
    """The capacity rule must read the tasks it counts.

    ``capacity_transition`` reads through ``list_tasks_degraded`` (the
    non-raising variant), so the patch target is that name. It was
    ``list_tasks`` before the completeness contract landed, and the rename
    broke this file's ``patch.object`` target with an AttributeError.

    These are unittest.TestCase cases on purpose: the CI job for this
    directory runs ``python -m unittest discover``, which collects ZERO
    pytest-style functions. As pytest functions they were not red -- they
    were GONE, and nothing ran them. (The directory-wide pytest-vs-unittest
    question is a separate change; this file is made runnable so the
    coverage it claims is actually exercised.)
    """

    def test_capacity_ignores_assigned_tasks_actioned_by_other_top_owners(self):
        doing = [
            content_task("one", ["Quinn", "Tom"]),
            content_task("two", ["Ash", "Ivy"]),
        ]
        with patch.object(capacity_transition, "list_tasks_degraded", return_value=doing):
            allowed, failures = capacity_transition.check_capacity(content_task("current"), 1)
        self.assertIs(allowed, True)
        self.assertEqual(failures, [])

    def test_capacity_counts_task_when_assignee_is_repeated_top_owner(self):
        doing = [content_task("one", ["Ivy", "Ash", "Ivy", "Tom"])]
        with patch.object(capacity_transition, "list_tasks_degraded", return_value=doing):
            allowed, failures = capacity_transition.check_capacity(content_task("current"), 1)
        self.assertIs(allowed, False)
        self.assertIn("capacity limit is 1", failures[0])

    def test_the_module_exports_the_read_the_test_patches(self):
        # The AttributeError that broke this file is a rename, so assert the
        # name the test patches is the name the module actually calls.
        self.assertTrue(hasattr(capacity_transition, "list_tasks_degraded"))


if __name__ == "__main__":
    unittest.main()
