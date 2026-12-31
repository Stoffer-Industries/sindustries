#!/usr/bin/env python3
"""Unit tests for pending_tech_design_approvals.

Run with: python3 -m unittest agents/skills/ops/tasks-api/scripts/test_pending_tech_design_approvals.py
"""

from __future__ import annotations

import os
import sys
import types
import unittest
import urllib.request
from unittest.mock import MagicMock, patch

# Make the sibling script importable
_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)

import pending_tech_design_approvals as p  # noqa: E402


def _fake_read(rows=None):
    """A completeness result with no rows, for tests that only care about
    WHICH statuses the CLI asks for."""
    census = {
        "rowsRead": 0,
        "distinctTasks": 0,
        "pagesRead": 1,
        "exhausted": True,
        "bounded": False,
        "filter": "limit=100",
        "truncated": False,
    }
    return types.SimpleNamespace(
        rows=rows or [],
        rows_read=0,
        distinct_tasks=0,
        pages_read=1,
        exhausted=True,
        bounded=False,
        filter="limit=100",
        census=lambda: dict(census),
    )


class ApiRequestProxyTest(unittest.TestCase):
    def test_bypasses_ambient_proxy_for_tasks_api_calls(self):
        opener = MagicMock()
        response = opener.open.return_value.__enter__.return_value
        response.read.return_value = b'{"data": []}'

        with patch.object(p.urllib.request, "build_opener", return_value=opener) as build_opener:
            result = p.api_request("GET", "http://tasks.test/api/v1", "/tasks")

        self.assertEqual(result, {"data": []})
        build_opener.assert_called_once()
        proxy_handler = build_opener.call_args.args[0]
        self.assertIsInstance(proxy_handler, urllib.request.ProxyHandler)
        self.assertEqual(proxy_handler.proxies, {})
        opener.open.assert_called_once()


class TaggedValuesTest(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(p.tagged_values([], "[tech-design]"), [])

    def test_starts_with_tag(self):
        comments = [
            {"text": "[tech-design] https://example.com/design.md"},
            {"text": "Some unrelated comment"},
        ]
        self.assertEqual(
            p.tagged_values(comments, "[tech-design]"),
            ["https://example.com/design.md"],
        )

    def test_substring_match_does_not_count(self):
        # The lobster's progress-checklist complaint contains the tag as a
        # SUBSTRING but not at the start. The old ad-hoc check matched this
        # as a false positive. The lobster's parser (and this script) does not.
        comments = [
            {
                "text": "[feature-task-progress-checklist]\n"
                "Missing task comment `[tech-design-approved] true`.\n"
                "Rowan already has an active task in `doing`."
            },
        ]
        self.assertEqual(
            p.tagged_values(comments, "[tech-design-approved]"),
            [],
        )


class TechDesignApprovedTest(unittest.TestCase):
    def test_approved_structured_row_is_approval(self):
        task = {"approvals": [{"type": "tech_design", "state": "approved"}]}
        self.assertTrue(p.tech_design_approved(task))

    def test_revoked_structured_row_is_not_approval(self):
        task = {"approvals": [{"type": "tech_design", "state": "revoked"}]}
        self.assertFalse(p.tech_design_approved(task))

    def test_legacy_comment_never_grants_approval(self):
        task = {"comments": [{"text": "[tech-design-approved] true"}], "approvals": []}
        self.assertFalse(p.tech_design_approved(task))

    def test_other_approval_type_is_not_approval(self):
        task = {"approvals": [{"type": "accepted", "state": "approved"}]}
        self.assertFalse(p.tech_design_approved(task))

    def test_no_approvals_is_not_approval(self):
        self.assertFalse(p.tech_design_approved({"approvals": []}))


class TechDesignUrlTest(unittest.TestCase):
    def test_first_non_empty_url(self):
        comments = [
            {"text": "[tech-design]"},  # empty value, skipped
            {"text": "[tech-design] https://example.com/design.md"},
        ]
        self.assertEqual(
            p.tech_design_url({"comments": comments}),
            "https://example.com/design.md",
        )

    def test_no_url(self):
        self.assertIsNone(p.tech_design_url({"comments": []}))

    def test_reads_the_url_only_projection_fact(self):
        """The reader prints the URL after the server strips comment prose."""
        projection = {"techDesignRef": "https://example.com/design.md"}
        self.assertEqual(
            p.tech_design_url(projection),
            "https://example.com/design.md",
        )
        self.assertNotIn("Full design rationale", str(projection))

    def test_the_projection_fact_wins_over_the_thread(self):
        self.assertEqual(
            p.tech_design_url(
                {
                    "techDesignRef": "https://example.com/from-projection.md",
                    "comments": [
                        {"text": "[tech-design] https://example.com/from-thread.md"}
                    ],
                }
            ),
            "https://example.com/from-projection.md",
        )

    def test_a_null_projection_fact_is_no_url(self):
        self.assertIsNone(p.tech_design_url({"techDesignRef": None}))


class FetchTaskForApprovalsTest(unittest.TestCase):
    """The reader prefers the compact projection and falls back to detail.

    A server that predates the fact does not ship `techDesignRef`, and a
    reader that trusts the absence would report an EMPTY queue. The
    fallback keeps the reader correct against either server.
    """

    def test_uses_the_projection_when_it_carries_the_fact(self):
        with patch.object(
            p, "fetch_workflow_projection", return_value={"techDesignRef": "u"}
        ), patch.object(p, "fetch_task_detail", return_value={"comments": []}) as detail:
            result = p.fetch_task_for_approvals("http://tasks.test", "task-1")
        self.assertEqual(result, {"techDesignRef": "u"})
        detail.assert_not_called()

    def test_falls_back_to_detail_when_the_projection_has_no_fact(self):
        with patch.object(
            p, "fetch_workflow_projection", return_value={}
        ), patch.object(p, "fetch_task_detail", return_value={"comments": []}) as detail:
            result = p.fetch_task_for_approvals("http://tasks.test", "task-1")
        self.assertEqual(result, {"comments": []})
        detail.assert_called_once()

    def test_falls_back_to_detail_when_the_projection_read_fails(self):
        with patch.object(
            p, "fetch_workflow_projection", side_effect=RuntimeError("boom")
        ), patch.object(p, "fetch_task_detail", return_value={"comments": []}) as detail:
            result = p.fetch_task_for_approvals("http://tasks.test", "task-1")
        self.assertEqual(result, {"comments": []})
        detail.assert_called_once()


class NeedsTechDesignReviewTest(unittest.TestCase):
    def test_task_type_feature(self):
        self.assertTrue(p.needs_tech_design_review({"taskType": "feature", "tags": []}))

    def test_feature_factory_tag(self):
        self.assertTrue(
            p.needs_tech_design_review({"taskType": None, "tags": ["feature-factory"]})
        )

    def test_unrelated_task(self):
        self.assertFalse(p.needs_tech_design_review({"taskType": "content", "tags": []}))

    def test_empty(self):
        self.assertFalse(p.needs_tech_design_review({}))


class ActiveStatusDefaultTest(unittest.TestCase):
    """Regression: the CLI used to default to NO status filter, which let
    terminal tasks into the queue whenever a tech_design row was revoked."""

    def test_active_statuses_matches_agent_task_queue(self):
        import agent_task_queue

        self.assertEqual(p.ACTIVE_STATUSES, agent_task_queue.ACTIVE_STATUSES)

    def test_no_status_flag_scopes_to_active_statuses(self):
        with patch.object(p, "get_base_url", return_value="http://tasks.test/api/v1"), \
             patch.object(sys, "argv", ["pending_tech_design_approvals.py", "--json"]), \
             patch.object(p, "read_tasks", return_value=_fake_read()) as read_tasks, \
             patch.object(p, "fetch_task_detail", return_value={}):
            with patch.object(sys, "stdout"):
                p.main()

        read_tasks.assert_called_once_with("http://tasks.test/api/v1", list(p.ACTIVE_STATUSES))

    def test_explicit_status_flag_still_overrides(self):
        with patch.object(p, "get_base_url", return_value="http://tasks.test/api/v1"), \
             patch.object(sys, "argv", ["pending_tech_design_approvals.py", "--status", "done", "--json"]), \
             patch.object(p, "read_tasks", return_value=_fake_read()) as read_tasks, \
             patch.object(p, "fetch_task_detail", return_value={}):
            with patch.object(sys, "stdout"):
                p.main()

        read_tasks.assert_called_once_with("http://tasks.test/api/v1", ["done"])


if __name__ == "__main__":
    unittest.main()
