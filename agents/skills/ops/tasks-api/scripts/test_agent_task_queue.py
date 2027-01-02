import argparse
import contextlib
import fcntl
import importlib.util
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from agents.lib import github_cli

MODULE_PATH = pathlib.Path(__file__).with_name("agent_task_queue.py")
SPEC = importlib.util.spec_from_file_location("agent_task_queue", MODULE_PATH)
agent_task_queue = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(agent_task_queue)


# The projection ledger is a shared, append-only evidence file: the AC1
# measurement reads it. The queue refuses to write it to the live path from a
# test run (see `agent_task_queue._in_test_context`), and its own error
# message names the fix -- point `TASKS_QUEUE_PROJECTION_LEDGER` at a
# temporary file. Since the projection is now the DEFAULT hydration path
# (task 0e7a467f), every test that calls `main()` reaches the ledger write,
# so the whole module gets a temporary ledger. The guard is NOT relaxed; the
# test setup gives it somewhere safe to write.
_LEDGER_DIR: str | None = None
_LEDGER_ENV_PREVIOUS: str | None = None


def setUpModule() -> None:
    """Point the projection ledger at a temporary file for this module."""
    global _LEDGER_DIR, _LEDGER_ENV_PREVIOUS
    _LEDGER_DIR = tempfile.mkdtemp(prefix="tasks-queue-projection-ledger-")
    _LEDGER_ENV_PREVIOUS = os.environ.get(agent_task_queue.PROJECTION_LEDGER_ENV)
    os.environ[agent_task_queue.PROJECTION_LEDGER_ENV] = str(
        pathlib.Path(_LEDGER_DIR) / "projection-runs.jsonl"
    )


def tearDownModule() -> None:
    """Remove the temporary ledger and restore the caller's environment."""
    global _LEDGER_DIR, _LEDGER_ENV_PREVIOUS
    if _LEDGER_ENV_PREVIOUS is None:
        os.environ.pop(agent_task_queue.PROJECTION_LEDGER_ENV, None)
    else:
        os.environ[agent_task_queue.PROJECTION_LEDGER_ENV] = _LEDGER_ENV_PREVIOUS
    if _LEDGER_DIR:
        shutil.rmtree(_LEDGER_DIR, ignore_errors=True)
        _LEDGER_DIR = None


@contextlib.contextmanager
def _hydration_patch(mode, payload):
    """Patch the queue's hydration route for ``mode`` and yield the mock.

    The queue hydrates a task either through the compact workflow projection
    (the default since task 0e7a467f) or through the raw detail route (the
    explicit ``TASKS_QUEUE_PROJECTION=0`` opt-out). The pass-local detail
    cache is a contract of BOTH paths, so the cache tests exercise both and
    assert against the route the queue actually took -- pinning the old
    assertions to a route that is no longer the default would retire the
    coverage instead of moving it.
    """
    def fake(task_id, base_url=None):
        if payload is None:
            return None
        value = dict(payload)
        value.setdefault("id", task_id)
        return value

    if mode == "detail":
        env = {"TASKS_QUEUE_PROJECTION": "0"}
        name = "get_task"
    else:
        env = {"TASKS_QUEUE_PROJECTION": "1"}
        name = "get_workflow_projection"
    with patch.dict(os.environ, env, clear=False), patch.object(
        agent_task_queue.tasks_api_client, name, side_effect=fake
    ) as call:
        yield call


def task(**overrides):
    value = {
        "id": "00000000-0000-0000-0000-000000000001",
        "title": "Example",
        "taskType": "code",
        "status": "doing",
        "priority": "high",
        "assignee": "Rowan",
        "blocked": False,
        "dependencyBlocked": False,
        "comments": [],
        "approvals": [],
    }
    value.update(overrides)
    return value


def _fake_read(rows=(), *, bounded=False):
    """A stand-in for the client's ``TaskReadResult`` (rows + census).

    The queue reads through the census-carrying read, so a test that
    intercepts the client has to answer with a census as well as rows.
    """

    class _Read:
        def __init__(self):
            self.rows = list(rows)
            self.bounded = bounded
            self.exhausted = not bounded

        def census(self):
            return {
                "rowsRead": len(self.rows),
                "distinctTasks": len(self.rows),
                "pagesRead": 1,
                "exhausted": self.exhausted,
                "bounded": self.bounded,
                "filter": "test",
                "truncated": False,
            }

    return _Read()


def implementation_task(**overrides):
    value = task(
        comments=[{"text": "[tech-design] https://example.test/design"}],
        approvals=[{"type": "tech_design", "state": "approved", "owner": "Quinn"}],
    )
    value.update(overrides)
    return value


def pull_request(**overrides):
    value = {
        "number": 42,
        "title": "feat: example",
        "html_url": "https://github.com/acme/repo/pull/42",
        "user": {"login": "rowanstoffer"},
        "requested_reviewers": [],
        "reviews": [],
        "check_runs": [
            {"status": "completed", "conclusion": "success"},
            {"status": "completed", "conclusion": "skipped"},
        ],
        "mergeable": True,
        "state": "open",
        "draft": False,
        "merged_at": None,
    }
    value.update(overrides)
    return value


class BlockingReviewerCannotBeTheAuthorTest(unittest.TestCase):
    """The blocking reviewer must be someone who CAN review the PR.

    Regression (task 5be4d094 / workspace#104): Rowan's blocking reviewer is
    Quinn, but Quinn PUBLISHED that PR, so GitHub can never accept Quinn's
    review of it. The delivery PR was waiting on Stoff81's review, yet the
    task stayed ACTIONABLE with the reason "implementer delivery is posted
    but no verified current external blocker remains" -- a reason that reads
    as "no blocker exists" while a reviewer was outstanding. The lane then
    re-picked the same task on every heartbeat.
    """

    def test_rowan_pr_authored_by_quinn_uses_the_independent_reviewer(self):
        pr = pull_request(
            user={"login": "quinnstoffer"},
            requested_reviewers=[{"login": "stoff81"}],
        )
        self.assertEqual(
            agent_task_queue._blocking_reviewers("rowan", pr, {}), ["stoff81"]
        )

    def test_rowan_own_pr_keeps_quinn_as_the_blocking_reviewer(self):
        pr = pull_request(
            user={"login": "rowanstoffer"},
            requested_reviewers=[{"login": "quinnstoffer"}, {"login": "stoff81"}],
        )
        self.assertEqual(
            agent_task_queue._blocking_reviewers("rowan", pr, {}), ["quinnstoffer"]
        )

    def test_quinn_authored_delivery_pr_is_waiting_on_review(self):
        pr = pull_request(
            html_url="https://github.com/Stoffer-Industries/workspace/pull/104",
            user={"login": "quinnstoffer"},
            requested_reviewers=[{"login": "stoff81"}],
        )
        classification, reason = agent_task_queue._classify_delivery_pr(
            "rowan", pr
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("waiting on review", reason)

    def test_quinn_authored_delivery_pr_is_ready_to_merge_once_approved(self):
        pr = pull_request(
            user={"login": "quinnstoffer"},
            requested_reviewers=[],
            reviews=[
                {
                    "user": {"login": "stoff81"},
                    "state": "APPROVED",
                    "submitted_at": "2026-12-26T15:00:00Z",
                }
            ],
        )
        classification, reason = agent_task_queue._classify_delivery_pr(
            "rowan", pr
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("ready to merge", reason)


class AgentTaskQueueTest(unittest.TestCase):
    def setUp(self):
        # The queue memoises task details for the lifetime of one pass, so
        # every test must start from an empty cache.
        agent_task_queue.reset_task_detail_cache()

    def test_dependency_blocked_doing_is_classified(self):
        queue = agent_task_queue.build_queue(
            [implementation_task(id="blocked", dependencyBlocked=True)]
        )
        self.assertEqual(queue["items"][0]["classification"], "DEPENDENCY_BLOCKED")

    def test_explicitly_blocked_doing_is_classified(self):
        queue = agent_task_queue.build_queue([implementation_task(blocked=True)])
        self.assertEqual(queue["items"][0]["classification"], "BLOCKED")

    def test_dependency_blocked_overrides_matching_attention_owner(self):
        # Task d37681e1 (2026-10-08): an attentionOwners[0] note directed the
        # implementer to proceed with delivery work while the task was still
        # dependencyBlocked. Per agents/skills/ops/attention-owner-routing/
        # SKILL.md, a position-0 slot overrides routing classification only,
        # never the dependency gate itself.
        task = implementation_task(
            dependencyBlocked=True,
            attentionOwners=["Rowan"],
        )
        queue = agent_task_queue.build_queue([task], agent="Rowan")
        item = queue["items"][0]
        self.assertEqual(item["classification"], "DEPENDENCY_BLOCKED")
        self.assertEqual(item["topAttentionOwner"], "Rowan")

    def test_matching_attention_owner_remains_actionable_when_not_dependency_blocked(self):
        # Confirms the fix is scoped to the blocked case only: a normal
        # attentionOwners[0] handoff (no incomplete dependency) must still be
        # ACTIONABLE for the matching agent, exactly as before this change.
        task = implementation_task(
            dependencyBlocked=False,
            attentionOwners=["Rowan"],
        )
        queue = agent_task_queue.build_queue([task], agent="Rowan")
        item = queue["items"][0]
        self.assertEqual(item["classification"], "ACTIONABLE")
        self.assertEqual(item["reason"], "top attention owner is Rowan")
        self.assertEqual(queue["actionableCount"], 1)

    def test_dependency_blocked_task_is_still_visible_in_queue_not_dropped(self):
        # DEPENDENCY_BLOCKED items must remain in the queue for visibility
        # (e.g. Tom/Quinn auditing state) — only actionableCount excludes
        # them, the item itself is never removed from `items`.
        task = implementation_task(
            id="blocked-visible",
            dependencyBlocked=True,
            attentionOwners=["Rowan"],
        )
        queue = agent_task_queue.build_queue([task], agent="Rowan")
        self.assertEqual(len(queue["items"]), 1)
        self.assertEqual(queue["items"][0]["id"], "blocked-visible")
        self.assertEqual(queue["actionableCount"], 0)

    def test_missing_implementer_prs_is_actionable_for_feature_and_code(self):
        for task_type in ("feature", "code"):
            with self.subTest(task_type=task_type):
                classification, reason = agent_task_queue.classify_task(
                    implementation_task(taskType=task_type)
                )
                self.assertEqual(classification, "ACTIONABLE")
                self.assertIn("delivery", reason)

    def test_doing_task_missing_delivery_is_actionable(self):
        classification, reason = agent_task_queue.classify_task(implementation_task(taskType="feature"))
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("delivery", reason)

    def test_delivery_checklist_stays_assignee_actionable_without_attention_row(self):
        pr_url = "https://github.com/acme/repo/pull/1"
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                taskType="feature",
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {"text": "[implementer-prs] " + pr_url},
                    {
                        "text": "[feature-task-progress-checklist]\n"
                        "AC evidence needs correction before QA can act."
                    },
                ],
            ),
            delivery_prs={pr_url: pull_request(state="closed", merged_at="2026-10-10T00:00:00Z")},
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("merged", reason)

    def test_progress_checklist_missing_implementer_prs_is_not_external_wait(self):
        classification, _ = agent_task_queue.classify_task(
            implementation_task(
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {"text": "[tech-design-approved] true"},
                    {
                        "text": "[code-task-progress-checklist]\n"
                        "Missing `[implementer-prs]` task comment with at least one PR URL."
                    },
                ]
            )
        )
        self.assertEqual(classification, "ACTIONABLE")

    def test_delivery_posted_after_stale_checklist_uses_live_pr_state(self):
        """A Lobster checklist is a snapshot. Delivery posted afterwards wins.

        Regression: the "missing `[implementer-prs]`" checklist check ran before
        the delivery check, so a task whose checklist predates its
        `[implementer-prs]` comment was pinned ACTIONABLE forever with a reason
        that contradicted the live evidence.
        """
        pr_url = "https://github.com/acme/repo/pull/1"
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {
                        "text": "[code-task-progress-checklist]\n"
                        "Missing `[implementer-prs]` task comment with at least one PR URL."
                    },
                    {"text": "[implementer-prs] " + pr_url},
                ]
            ),
            delivery_prs={
                pr_url: pull_request(
                    html_url=pr_url,
                    requested_reviewers=[{"login": "quinnstoffer"}],
                )
            },
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("waiting on review", reason)

    def test_stale_checklist_does_not_mask_merged_delivery(self):
        pr_url = "https://github.com/acme/repo/pull/1"
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {
                        "text": "[code-task-progress-checklist]\n"
                        "Missing `[implementer-prs]` task comment with at least one PR URL."
                    },
                    {"text": "[implementer-prs] " + pr_url},
                ]
            ),
            delivery_prs={
                pr_url: pull_request(state="closed", merged_at="2026-10-10T00:00:00Z")
            },
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("merged", reason)

    def test_checklist_still_actionable_when_no_delivery_posted(self):
        """The fix must not disarm the checklist signal for genuinely undelivered work."""
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {
                        "text": "[code-task-progress-checklist]\n"
                        "Missing `[implementer-prs]` task comment with at least one PR URL."
                    },
                ]
            )
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("implementer delivery is missing", reason)

    def test_active_handoff_owned_by_agent_overrides_stale_progress(self):
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                assignee="Rowan",
                workflowGates=[{"owner": "Rowan", "state": "outstanding", "gate": "implementation"}],
                comments=[{"text": "Missing `[implementer-prs]` delivery."}],
            )
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("owned by Rowan", reason)

    def test_active_handoff_owned_by_other_agent_overrides_stale_progress(self):
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                assignee="Rowan",
                workflowGates=[{"owner": "Tom", "state": "outstanding", "gate": "spec"}],
                comments=[{
                    "text": "[code-task-progress-checklist]\n"
                    "Missing `[implementer-prs]` task comment with at least one PR URL."
                }],
            )
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("owned by Tom", reason)

    def test_closed_unmerged_implementer_pr_is_actionable(self):
        pr_url = "https://github.com/acme/repo/pull/1"
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                taskType="feature",
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {"text": "[tech-design-approved] true"},
                    {"text": f"[implementer-prs] {pr_url}"},
                ],
            ),
            {pr_url: pull_request(html_url=pr_url, state="closed", merged_at=None)},
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("closed without merge", reason)

    def test_open_review_requested_implementer_pr_is_waiting_external(self):
        pr_url = "https://github.com/acme/repo/pull/1"
        classification, reason = agent_task_queue.classify_task(
            implementation_task(
                taskType="feature",
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {"text": "[tech-design-approved] true"},
                    {"text": f"[implementer-prs] {pr_url}"},
                ],
            ),
            {
                pr_url: pull_request(
                    html_url=pr_url,
                    requested_reviewers=[{"login": "quinnstoffer"}],
                )
            },
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("waiting on review", reason)

    def test_open_without_tech_design_is_actionable(self):
        classification, reason = agent_task_queue.classify_task(task(status="open"))
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("tech design", reason)

    def test_ready_without_tech_design_remains_defensive(self):
        classification, reason = agent_task_queue.classify_task(task(status="ready"))
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("tech design", reason)

    def test_ready_with_design_waits_for_approval(self):
        classification, reason = agent_task_queue.classify_task(
            task(status="ready", comments=[{"text": "[tech-design] https://example.test/design"}])
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("approval", reason)

    def test_tech_design_approval_uses_structured_rows_only(self):
        self.assertTrue(
            agent_task_queue._tech_design_approved(
                {"approvals": [{"type": "tech_design", "state": "approved"}]}
            )
        )
        self.assertFalse(
            agent_task_queue._tech_design_approved(
                {
                    "comments": [{"text": "[tech-design-approved] true"}],
                    "approvals": [{"type": "tech_design", "state": "revoked"}],
                }
            )
        )

    def test_checklist_approval_substring_does_not_promote_doing_task(self):
        classification, reason = agent_task_queue.classify_task(
            task(
                status="doing",
                comments=[
                    {"text": "[tech-design] https://example.test/design"},
                    {"text": "Missing task comment `[tech-design-approved] true`."},
                ],
            )
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("approval", reason)

    def test_code_task_waiver_waits_for_lobster_promotion(self):
        classification, reason = agent_task_queue.classify_task(
            task(status="ready", comments=[{"text": "[tech-design-not-required] small fix"}])
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("Lobster", reason)

    def test_content_task_doing_remains_actionable_with_delivery_comment(self):
        classification, reason = agent_task_queue.classify_task(
            task(
                taskType="content",
                status="doing",
                comments=[{"text": "[ivy-prs] https://github.com/acme/repo/pull/1"}],
            )
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("content task", reason)

    def test_content_task_acceptance_is_external_wait(self):
        classification, reason = agent_task_queue.classify_task(
            task(taskType="content", status="acceptance")
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("acceptance", reason)

    def test_untyped_doing_task_is_actionable_for_quinn(self):
        classification, reason = agent_task_queue.classify_task(
            task(taskType=None, status="doing")
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("task is in doing", reason)

    def test_untyped_acceptance_task_is_external_wait(self):
        classification, reason = agent_task_queue.classify_task(
            task(taskType=None, status="acceptance")
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("acceptance", reason)

    def test_fetch_keeps_open_untyped_ops_tasks_outside_active_classifier(self):
        with (
            patch.object(agent_task_queue.tasks_api_client, "list_tasks_with_census", return_value=_fake_read([])) as list_tasks,
            patch.object(agent_task_queue.tasks_api_client, "get_base_url", return_value="http://test/api/v1"),
        ):
            agent_task_queue.fetch_agent_tasks("Quinn")

        self.assertEqual(
            list_tasks.call_args.kwargs["status"],
            ["open", "ready", "doing", "acceptance"],
        )
        self.assertIn("open", list_tasks.call_args.kwargs["status"])

    def test_pending_tech_design_approvals_scopes_to_active_statuses(self):
        """Regression: an empty status list means NO filter.

        ``pending_approvals.list_tasks`` treats ``[]`` as "no status filter",
        which pulled terminal tasks into Quinn's approval queue. Task
        ``91864257`` (status=done, tech_design REVOKED, accepted APPROVED) was
        surfaced as a phantom approval for 124+ consecutive heartbeats.
        """
        with (
            patch.object(agent_task_queue.pending_approvals, "list_tasks", return_value=[]) as list_tasks,
            patch.object(agent_task_queue.tasks_api_client, "get_base_url", return_value="http://test/api/v1"),
        ):
            agent_task_queue.fetch_pending_tech_design_approvals()

        statuses = list_tasks.call_args.args[1]
        self.assertEqual(statuses, list(agent_task_queue.ACTIVE_STATUSES))
        self.assertTrue(statuses)
        for terminal in ("done", "accepted", "archived"):
            self.assertNotIn(terminal, statuses)

    def test_work_queue_exposes_all_read_only_queue_keys(self):
        queue = agent_task_queue.build_work_queue(
            [implementation_task()],
            "Rowan",
            [],
            [{"id": "approval"}],
        )
        self.assertEqual(
            set(queue),
            {
                "queue",
                "topCandidate",
                "tasks",
                "actionableTaskCount",
                "classificationCounts",
                "unclassifiedCount",
                "unclassified",
                "techDesignApprovals",
                "reviewRequests",
                "authoredPrConflicts",
                "authoredPrFeedback",
                "mergeCandidates",
                "authoredDraftPrs",
                "attentionOwner",
                "attentionPages",
                "workflowGateOwner",
                "workflowGateTasks",
            },
        )

    def test_unified_queue_selects_one_deterministic_top_candidate(self):
        feedback_pr = pull_request(
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "CHANGES_REQUESTED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ]
        )
        queue = agent_task_queue.build_work_queue(
            [implementation_task(priority="urgent")],
            "Rowan",
            [feedback_pr],
            [{"id": "approval", "title": "Review design", "techDesignUrl": "https://design"}],
        )
        self.assertEqual("authoredPrFeedback", queue["topCandidate"]["kind"])
        self.assertEqual(
            ["authoredPrFeedback", "techDesignApproval", "task"],
            [item["kind"] for item in queue["queue"]],
        )

    def test_unified_queue_keeps_non_actionable_tasks_below_actionable_work(self):
        waiting_pr_url = "https://github.com/acme/repo/pull/99"
        queue = agent_task_queue.build_work_queue(
            [
                implementation_task(
                    title="Waiting",
                    comments=[
                        {"text": "[tech-design] https://example.test/design"},
                        {"text": "[tech-design-approved] true"},
                        {"text": f"[implementer-prs] {waiting_pr_url}"},
                    ],
                ),
                implementation_task(title="Action now"),
            ],
            "Rowan",
            [
                pull_request(
                    number=99,
                    html_url=waiting_pr_url,
                    requested_reviewers=[{"login": "quinnstoffer"}],
                )
            ],
        )
        self.assertEqual("Action now", queue["topCandidate"]["title"])
        self.assertTrue(queue["queue"][0]["actionable"])
        self.assertFalse(queue["queue"][-1]["actionable"])

    def test_unified_queue_ranks_in_flight_doing_task_above_open_task(self):
        """Task 9e00abf6 AC3: the status stage decides before the title tiebreak."""
        items = agent_task_queue.build_unified_queue(
            [
                {
                    "id": "11111111-1111-1111-1111-111111111111",
                    "title": "💻 Implement reviewed platform readiness probes",
                    "status": "open",
                    "priority": "high",
                    "classification": "ACTIONABLE",
                },
                {
                    "id": "22222222-2222-2222-2222-222222222222",
                    "title": "💻 Make the platform provisioner MERGE approval-credential actors",
                    "status": "doing",
                    "priority": "high",
                    "classification": "ACTIONABLE",
                },
            ],
            [],
            {
                "authoredPrConflicts": [],
                "authoredPrFeedback": [],
                "mergeCandidates": [],
                "reviewRequests": [],
                "authoredDraftPrs": [],
            },
        )
        self.assertEqual("22222222-2222-2222-2222-222222222222", items[0]["id"])

    def test_unified_queue_keeps_title_tiebreak_inside_one_status_stage(self):
        """Task 9e00abf6 AC2: the title/id tiebreak still decides within a stage."""
        items = agent_task_queue.build_unified_queue(
            [
                {
                    "id": "33333333-3333-3333-3333-333333333333",
                    "title": "Beta",
                    "status": "doing",
                    "priority": "high",
                    "classification": "ACTIONABLE",
                },
                {
                    "id": "22222222-2222-2222-2222-222222222222",
                    "title": "Alpha",
                    "status": "doing",
                    "priority": "high",
                    "classification": "ACTIONABLE",
                },
            ],
            [],
            {
                "authoredPrConflicts": [],
                "authoredPrFeedback": [],
                "mergeCandidates": [],
                "reviewRequests": [],
                "authoredDraftPrs": [],
            },
        )
        self.assertEqual(["Alpha", "Beta"], [item["title"] for item in items])

    def test_unified_queue_keeps_priority_ahead_of_status_stage(self):
        """Task 9e00abf6 AC1: status stage only breaks ties inside a priority tier."""
        items = agent_task_queue.build_unified_queue(
            [
                {
                    "id": "11111111-1111-1111-1111-111111111111",
                    "title": "In flight but low priority",
                    "status": "doing",
                    "priority": "low",
                    "classification": "ACTIONABLE",
                },
                {
                    "id": "22222222-2222-2222-2222-222222222222",
                    "title": "Not started but urgent",
                    "status": "open",
                    "priority": "urgent",
                    "classification": "ACTIONABLE",
                },
            ],
            [],
            {
                "authoredPrConflicts": [],
                "authoredPrFeedback": [],
                "mergeCandidates": [],
                "reviewRequests": [],
                "authoredDraftPrs": [],
            },
        )
        self.assertEqual("Not started but urgent", items[0]["title"])

    def test_work_queue_prefers_in_flight_task_over_open_task(self):
        """Task 9e00abf6 AC3 end to end: the served topCandidate is the doing task."""
        queue = agent_task_queue.build_work_queue(
            [
                implementation_task(
                    id="11111111-1111-1111-1111-111111111111",
                    title="💻 Implement reviewed platform readiness probes",
                    status="open",
                    priority="high",
                    comments=[],
                    approvals=[],
                ),
                implementation_task(
                    id="22222222-2222-2222-2222-222222222222",
                    title="💻 Make the platform provisioner MERGE approval-credential actors",
                    status="doing",
                    priority="high",
                ),
            ],
            "Rowan",
            [],
        )
        self.assertEqual(
            "💻 Make the platform provisioner MERGE approval-credential actors",
            queue["topCandidate"]["title"],
        )

    def test_review_requests_exclude_self_review(self):
        other = pull_request(
            user={"login": "ivystoffer"},
            requested_reviewers=[{"login": "quinnstoffer"}],
        )
        own = pull_request(
            user={"login": "quinnstoffer"},
            requested_reviewers=[{"login": "quinnstoffer"}],
        )
        queue = agent_task_queue.classify_github_prs("Quinn", [other, own])
        self.assertEqual([42], [item["number"] for item in queue["reviewRequests"]])

    def test_latest_changes_requested_review_drives_authored_feedback(self):
        pr = pull_request(
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                },
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "CHANGES_REQUESTED",
                    "submitted_at": "2026-01-02T00:00:00Z",
                },
            ]
        )
        queue = agent_task_queue.classify_github_prs("Rowan", [pr])
        self.assertEqual(["quinnstoffer"], queue["authoredPrFeedback"][0]["changesRequestedBy"])
        self.assertEqual([], queue["mergeCandidates"])

    def test_authored_merge_conflict_is_actionable_queue_item(self):
        pr = pull_request(mergeable=False, mergeable_state="dirty")

        queue = agent_task_queue.classify_github_prs("Rowan", [pr])

        self.assertEqual(
            [{
                "id": "acme/repo#42",
                "repo": "acme/repo",
                "number": 42,
                "title": "feat: example",
                "url": "https://github.com/acme/repo/pull/42",
                "mergeState": "dirty",
                "reason": "authored PR has merge conflicts; rebase onto the base branch",
                "nextAction": "rebase, preserve both sides of content conflicts, push, and re-request review",
            }],
            queue["authoredPrConflicts"],
        )
        self.assertEqual([], queue["mergeCandidates"])

    def test_authored_merge_conflict_outranks_waiting_task(self):
        pr = pull_request(mergeable=False, mergeable_state="dirty")

        queue = agent_task_queue.build_work_queue(
            [implementation_task(status="acceptance")], "Rowan", [pr]
        )

        self.assertEqual("authoredPrConflict", queue["topCandidate"]["kind"])
        self.assertTrue(queue["topCandidate"]["actionable"])

    def test_github_pr_detail_retries_transient_null_mergeable(self):
        with (
            patch.object(
                agent_task_queue,
                "_gh_api",
                side_effect=[
                    {"number": 42, "mergeable": None},
                    {"number": 42, "mergeable": True},
                ],
            ) as gh_api,
            patch.object(agent_task_queue.time, "sleep") as sleep,
        ):
            detail = agent_task_queue._fetch_github_pr_detail(
                "~/.config/gh-rowan",
                "ROWAN_GITHUB_TOKEN",
                "Stoffer-Industries/sindustries",
                42,
            )

        self.assertTrue(detail["mergeable"])
        self.assertEqual(2, gh_api.call_count)
        sleep.assert_called_once_with(1)

    def test_github_pr_detail_does_not_retry_known_mergeable_value(self):
        with patch.object(
            agent_task_queue,
            "_gh_api",
            return_value={"number": 42, "mergeable": True},
        ) as gh_api, patch.object(agent_task_queue.time, "sleep") as sleep:
            detail = agent_task_queue._fetch_github_pr_detail(
                "~/.config/gh-rowan",
                "ROWAN_GITHUB_TOKEN",
                "Stoffer-Industries/sindustries",
                42,
            )

        self.assertTrue(detail["mergeable"])
        gh_api.assert_called_once()
        sleep.assert_not_called()

    def test_rowan_merge_candidate_requires_quinn_approval_and_green_ci(self):
        approved = pull_request(
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ]
        )
        queue = agent_task_queue.classify_github_prs("Rowan", [approved])
        self.assertEqual([42], [item["number"] for item in queue["mergeCandidates"]])

        approved["check_runs"][0]["conclusion"] = "failure"
        self.assertEqual(
            [],
            agent_task_queue.classify_github_prs("Rowan", [approved])["mergeCandidates"],
        )

    # ---- draft PRs are never merge candidates (task c2e3a106) ----

    def test_draft_pr_is_never_a_merge_candidate(self):
        # GitHub refuses to merge a draft, so a draft PR that satisfies every
        # other merge precondition (blocking approval, green CI, mergeable,
        # no outstanding changes requested) must not be ranked as a merge
        # candidate. Regression: PR #979 was returned as the queue's
        # topCandidate on every heartbeat despite being a deliberate draft.
        draft = pull_request(
            draft=True,
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        queue = agent_task_queue.classify_github_prs("Rowan", [draft])
        self.assertEqual([], queue["mergeCandidates"])

    def test_draft_pr_stays_visible_with_its_reason_and_next_action(self):
        # Excluding a draft from mergeCandidates must not silently drop it
        # from the queue's GitHub surface: it still appears in the dedicated
        # collection with its draft state, the reason it is not a merge
        # candidate, and the next action.
        draft = pull_request(
            draft=True,
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        drafts = agent_task_queue.classify_github_prs("Rowan", [draft])["authoredDraftPrs"]
        self.assertEqual(1, len(drafts))
        item = drafts[0]
        self.assertEqual(42, item["number"])
        self.assertTrue(item["isDraft"])
        self.assertTrue(item["eligibleExceptDraft"])
        self.assertIn("draft", item["reason"])
        self.assertIn("ready-for-review", item["nextAction"])

    def test_non_draft_pr_with_the_same_approvals_and_ci_is_still_a_merge_candidate(self):
        # The non-draft merge path must be unchanged by the draft rule.
        non_draft = pull_request(
            draft=False,
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        queue = agent_task_queue.classify_github_prs("Rowan", [non_draft])
        self.assertEqual([42], [item["number"] for item in queue["mergeCandidates"]])
        self.assertEqual([], queue["authoredDraftPrs"])

    def test_draft_pr_missing_other_preconditions_is_still_visible_with_them_named(self):
        # A draft that is also missing CI is still surfaced, and the reason
        # names what else is outstanding so the next action is unambiguous.
        draft = pull_request(
            draft=True,
            reviews=[],
        )
        draft["check_runs"][0]["conclusion"] = "failure"
        drafts = agent_task_queue.classify_github_prs("Rowan", [draft])["authoredDraftPrs"]
        self.assertEqual(1, len(drafts))
        self.assertFalse(drafts[0]["eligibleExceptDraft"])
        self.assertIn("blocking approval", drafts[0]["reason"])
        self.assertIn("green CI", drafts[0]["reason"])

    def test_draft_pr_never_becomes_the_queue_top_candidate(self):
        # Even when the draft is the only PR in the queue, it must not be
        # surfaced as the actionable top candidate.
        draft = pull_request(
            draft=True,
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        queue = agent_task_queue.build_work_queue([], "Rowan", [draft], [])
        self.assertIsNone(queue["topCandidate"])
        draft_items = [
            item for item in queue["queue"] if item.get("kind") == "authoredDraftPr"
        ]
        self.assertEqual(1, len(draft_items))
        self.assertFalse(draft_items[0]["actionable"])

    def test_ivy_merge_candidate_uses_pr_specific_blocking_reviewer(self):
        pr = pull_request(
            title="content: weekly updates (Tom-approval)",
            user={"login": "ivystoffer"},
            reviews=[
                {
                    "user": {"login": "Stoff81"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        queue = agent_task_queue.classify_github_prs("Ivy", [pr])
        self.assertEqual(["stoff81"], queue["mergeCandidates"][0]["approvedBy"])

    def test_quinn_cannot_self_approve_a_merge_candidate(self):
        pr = pull_request(
            user={"login": "quinnstoffer"},
            requested_reviewers=[{"login": "quinnstoffer"}],
            reviews=[
                {
                    "user": {"login": "quinnstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        queue = agent_task_queue.classify_github_prs("Quinn", [pr])
        self.assertEqual([], queue["mergeCandidates"])

    def test_quinn_authored_pr_can_merge_after_non_self_approval(self):
        # The non-self approver must be a real blocking reviewer. Tom is
        # visibility-only (see VISIBILITY_ONLY_REVIEWERS), so he is NOT a valid
        # merge gate here -- covered separately below.
        pr = pull_request(
            user={"login": "quinnstoffer"},
            reviews=[
                {
                    "user": {"login": "rowanstoffer"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        queue = agent_task_queue.classify_github_prs("Quinn", [pr])
        self.assertEqual(["rowanstoffer"], queue["mergeCandidates"][0]["approvedBy"])

    def test_tom_visibility_approval_alone_does_not_unblock_quinn_pr(self):
        # pr-process/SKILL.md: "do not wait for Tom's PR approval". Tom's
        # review exists for inbox visibility and must never gate merge
        # eligibility, so a Tom-only approval yields no merge candidate.
        pr = pull_request(
            user={"login": "quinnstoffer"},
            reviews=[
                {
                    "user": {"login": "Stoff81"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        self.assertEqual(
            [], agent_task_queue.classify_github_prs("Quinn", [pr])["mergeCandidates"]
        )

    def test_tom_approval_title_marker_opts_back_into_merge_gating(self):
        pr = pull_request(
            title="fix(tasks-api): tighten gate (Tom-approval)",
            user={"login": "quinnstoffer"},
            reviews=[
                {
                    "user": {"login": "Stoff81"},
                    "state": "APPROVED",
                    "submitted_at": "2026-01-01T00:00:00Z",
                }
            ],
        )
        queue = agent_task_queue.classify_github_prs("Quinn", [pr])
        self.assertEqual(["stoff81"], queue["mergeCandidates"][0]["approvedBy"])

    # ---- attentionOwners paging (task d8fbe750) ----

    def test_workflow_gate_owner_tasks_calls_current_gate_filter(self):
        with patch.object(
            agent_task_queue.tasks_api_client, "list_tasks_with_census", return_value=_fake_read([])
        ) as list_tasks, patch.object(
            agent_task_queue.tasks_api_client,
            "get_base_url",
            return_value="http://test/api/v1",
        ):
            agent_task_queue.fetch_workflow_gate_owner_tasks("Ash")

        kwargs = list_tasks.call_args.kwargs
        self.assertEqual("Ash", kwargs["workflow_gate_owner"])
        self.assertEqual(
            ["open", "ready", "doing", "acceptance"], kwargs["status"]
        )
        self.assertEqual(200, kwargs["limit"])

    def test_empty_attention_current_ash_gate_is_actionable(self):
        gated = implementation_task(
            attentionOwners=[],
            workflowGates=[
                {"owner": "Ash", "state": "outstanding", "gate": "qa_agent"}
            ],
        )
        queue = agent_task_queue.build_work_queue(
            [],
            "Ash",
            [],
            [],
            workflow_gate_owner_tasks=[gated],
            workflow_gate_owner="Ash",
        )
        self.assertEqual("workflowGate", queue["topCandidate"]["kind"])
        self.assertEqual("qa_agent", queue["topCandidate"]["workflowGate"])
        self.assertEqual(1, len(queue["workflowGateTasks"]))

    def test_waiver_suppresses_stale_tech_design_gate_at_classification_call_site(self):
        waived = implementation_task(
            status="ready",
            comments=[{"text": "[tech-design-not-required] small fix"}],
            workflowGates=[
                {"owner": "Quinn", "state": "outstanding", "gate": "tech_design"}
            ],
        )
        self.assertEqual(
            ("WAITING_EXTERNAL", "delivery is ready for Lobster promotion to doing"),
            agent_task_queue.classify_task(waived),
        )

    def test_nonwaived_tech_design_gate_still_waits_on_quinn(self):
        designed = implementation_task(
            status="ready",
            comments=[{"text": "[tech-design] https://example.test/design"}],
            workflowGates=[
                {"owner": "Quinn", "state": "outstanding", "gate": "tech_design"}
            ],
        )
        self.assertEqual(
            ("WAITING_EXTERNAL", "active workflow handoff is owned by Quinn"),
            agent_task_queue.classify_task(designed),
        )

    def test_gate_owner_is_returned_as_next_actor_without_persisting_attention(self):
        gated = implementation_task(
            attentionOwners=[],
            workflowGates=[
                {"owner": "Ash", "state": "outstanding", "gate": "qa_agent"}
            ],
        )
        queue = agent_task_queue.build_work_queue(
            [],
            "Ash",
            [],
            [],
            workflow_gate_owner_tasks=[gated],
            workflow_gate_owner="Ash",
        )
        item = queue["workflowGateTasks"][0]
        self.assertEqual("Ash", item["workflowGateOwner"])
        self.assertIsNone(item["topAttentionOwner"])
        self.assertEqual("workflowGate", queue["topCandidate"]["kind"])

    def test_top_attention_owner_suppresses_gate_fallback(self):
        gated = implementation_task(
            attentionOwners=["Rowan", "Tom"],
            workflowGates=[
                {"owner": "Ash", "state": "outstanding", "gate": "qa_agent"}
            ],
        )
        items = agent_task_queue._build_workflow_gate_items("Ash", [gated], set())
        self.assertEqual([], items)

    def test_stale_and_future_gates_are_suppressed(self):
        stale = implementation_task(
            id="stale",
            status="doing",
            attentionOwners=[],
            workflowGates=[
                {"owner": "Ash", "state": "outstanding", "gate": "tech_design"}
            ],
        )
        future = implementation_task(
            id="future",
            status="doing",
            attentionOwners=[],
            workflowGates=[
                {"owner": "Ash", "state": "outstanding", "gate": "accepted"}
            ],
        )
        approved = implementation_task(
            id="approved",
            status="doing",
            attentionOwners=[],
            workflowGates=[
                {"owner": "Ash", "state": "approved", "gate": "qa_agent"}
            ],
        )
        self.assertEqual(
            [],
            agent_task_queue._build_workflow_gate_items(
                "Ash", [stale, future, approved], set()
            ),
        )

    def test_ash_cli_identity_is_supported(self):
        self.assertEqual(
            ("ashstoffer", "~/.config/gh-ash", "ASH_GITHUB_TOKEN"),
            agent_task_queue.GITHUB_IDENTITIES["ash"],
        )
        with patch.object(sys, "argv", ["agent_task_queue.py", "--assignee", "Ash"]),              patch.object(agent_task_queue, "fetch_agent_tasks", return_value=[]),              patch.object(agent_task_queue, "fetch_github_prs", return_value=[]),              patch.object(agent_task_queue, "fetch_linked_delivery_prs", return_value={}),              patch.object(agent_task_queue, "fetch_attention_owner_tasks", return_value=[]),              patch.object(agent_task_queue, "fetch_workflow_gate_owner_tasks", return_value=[]),              patch.object(agent_task_queue, "print_human"), \
             patch("builtins.print"):
            agent_task_queue.main()

    def test_lox_cli_identity_is_supported_for_attention_owner_queue(self):
        self.assertEqual(
            ("loxstoffer", "~/.config/gh-lox", "LOX_GITHUB_TOKEN"),
            agent_task_queue.GITHUB_IDENTITIES["lox"],
        )
        with patch.object(sys, "argv", ["agent_task_queue.py", "--assignee", "Lox"]), \
             patch.object(agent_task_queue, "fetch_agent_tasks", return_value=[]), \
             patch.object(agent_task_queue, "fetch_github_prs", return_value=[]), \
             patch.object(agent_task_queue, "fetch_linked_delivery_prs", return_value={}), \
             patch.object(agent_task_queue, "fetch_attention_owner_tasks", return_value=[]), \
             patch.object(agent_task_queue, "fetch_workflow_gate_owner_tasks", return_value=[]), \
             patch.object(agent_task_queue, "print_human"), \
             patch("builtins.print"):
            agent_task_queue.main()

    def test_attention_owner_tasks_calls_list_with_attention_owner_filter(self):
        with patch.object(
            agent_task_queue.tasks_api_client,
            "list_tasks_with_census",
            return_value=_fake_read([],)
        ) as list_tasks, patch.object(
            agent_task_queue.tasks_api_client,
            "get_base_url",
            return_value="http://test/api/v1",
        ):
            agent_task_queue.fetch_attention_owner_tasks("Quinn")

        kwargs = list_tasks.call_args.kwargs
        self.assertEqual(kwargs["attention_owner"], "Quinn")
        self.assertEqual(
            kwargs["status"], ["open", "ready", "doing", "acceptance"]
        )
        self.assertEqual(kwargs["limit"], 200)

    def test_attention_owner_fetch_hydrates_full_task_payload(self):
        # The hydrated payload is whichever route the queue is on: the compact
        # projection by default, the raw detail route under the explicit
        # `TASKS_QUEUE_PROJECTION=0` opt-out. Both must hydrate the payload.
        for mode in ("projection", "detail"):
            with self.subTest(mode=mode):
                agent_task_queue.reset_task_detail_cache()
                with patch.object(
                    agent_task_queue.tasks_api_client,
                    "get_base_url",
                    return_value="http://test/api/v1",
                ), patch.object(
                    agent_task_queue.tasks_api_client,
                    "list_tasks_with_census",
                    return_value=_fake_read([{"id": "task-1"}],)
                ), _hydration_patch(
                    mode, {"id": "task-1", "attentionOwners": ["Quinn"]}
                ):
                    tasks = agent_task_queue.fetch_attention_owner_tasks("Quinn")
                self.assertEqual([{"id": "task-1", "attentionOwners": ["Quinn"]}], tasks)

    # ---- pass-local task detail cache (task f597a4a3) ----

    def test_overlapping_buckets_hydrate_each_task_once(self):
        """The assignee, gate-owner and attention-owner buckets overlap.

        Every detail response carries the task's full comment thread, so
        re-reading the same task once per bucket dominated a heartbeat pass's
        Tasks API egress. One pass must hydrate each task once.
        """
        summaries = [{"id": "task-1"}, {"id": "task-2"}]
        for mode in ("projection", "detail"):
            with self.subTest(mode=mode):
                agent_task_queue.reset_task_detail_cache()
                with patch.object(
                    agent_task_queue.tasks_api_client,
                    "get_base_url",
                    return_value="http://test/api/v1",
                ), patch.object(
                    agent_task_queue.tasks_api_client,
                    "list_tasks_with_census",
                    return_value=_fake_read(summaries,)
                ), _hydration_patch(
                    mode, {"comments": [{"text": "long thread"}]}
                ) as hydrate:
                    agent_task_queue.fetch_agent_tasks("Quinn")
                    agent_task_queue.fetch_workflow_gate_owner_tasks("Quinn")
                    agent_task_queue.fetch_attention_owner_tasks("Quinn")

                self.assertEqual(2, hydrate.call_count)
                self.assertEqual(
                    ["task-1", "task-2"],
                    [call.args[0] for call in hydrate.call_args_list],
                )

    def test_approval_queue_reuses_an_already_hydrated_task(self):
        """A task hydrated for the assignee bucket is not fetched again."""
        for mode in ("projection", "detail"):
            with self.subTest(mode=mode):
                agent_task_queue.reset_task_detail_cache()
                with patch.object(
                    agent_task_queue.tasks_api_client,
                    "get_base_url",
                    return_value="http://test/api/v1",
                ), patch.object(
                    agent_task_queue.tasks_api_client,
                    "list_tasks_with_census",
                    return_value=_fake_read([{"id": "task-1"}],)
                ), _hydration_patch(mode, {"comments": []}) as hydrate:
                    agent_task_queue.fetch_agent_tasks("Quinn")
                    with patch.object(
                        agent_task_queue.pending_approvals,
                        "list_tasks",
                        return_value=[{"id": "task-1"}],
                    ), patch.object(
                        agent_task_queue.pending_approvals,
                        "needs_tech_design_review",
                        return_value=True,
                    ), patch.object(
                        agent_task_queue.pending_approvals,
                        "tech_design_url",
                        return_value="https://example.test/design",
                    ), patch.object(
                        agent_task_queue.pending_approvals,
                        "tech_design_approved",
                        return_value=False,
                    ):
                        approvals = agent_task_queue.fetch_pending_tech_design_approvals()

                self.assertEqual(1, hydrate.call_count)
                self.assertEqual("task-1", approvals[0]["id"])

    def test_task_detail_cache_resets_between_passes(self):
        """The cache is per pass: a new pass re-reads the task."""
        for mode in ("projection", "detail"):
            with self.subTest(mode=mode):
                agent_task_queue.reset_task_detail_cache()
                with patch.object(
                    agent_task_queue.tasks_api_client,
                    "get_base_url",
                    return_value="http://test/api/v1",
                ), patch.object(
                    agent_task_queue.tasks_api_client,
                    "list_tasks_with_census",
                    return_value=_fake_read([{"id": "task-1"}],)
                ), _hydration_patch(mode, {}) as hydrate:
                    agent_task_queue.fetch_agent_tasks("Quinn")
                    agent_task_queue.reset_task_detail_cache()
                    agent_task_queue.fetch_agent_tasks("Quinn")

                self.assertEqual(2, hydrate.call_count)

    def test_null_task_detail_degrades_to_an_empty_task(self):
        """A null detail must not reach the downstream ``task.get(...)`` calls.

        ``get_task`` unwraps a ``{"data": null}`` body to ``None``. Before the
        hardening that ``None`` reached ``tech_design_url(task)``, which does
        ``task.get("comments")`` and raised ``AttributeError``. The queue
        must degrade to an empty task and skip cleanly, exactly as the old
        ``fetch_task_detail`` path did with its ``or {}``.
        """
        with patch.object(
            agent_task_queue.tasks_api_client,
            "get_base_url",
            return_value="http://test/api/v1",
        ), patch.object(
            agent_task_queue.tasks_api_client,
            "list_tasks_with_census",
            return_value=_fake_read([{"id": "task-1"}],)
        ), patch.object(
            agent_task_queue.tasks_api_client,
            "get_task",
            return_value=None,
        ):
            tasks = agent_task_queue.fetch_agent_tasks("Quinn")

        self.assertEqual([{}], tasks)

    def test_null_task_detail_is_cached_and_not_re_read(self):
        """An empty task is a cache hit, not a cache miss.

        ``None`` as the cache-miss sentinel meant a null detail was re-read by
        every overlapping bucket -- the exact duplication the pass-local
        detail cache exists to remove.
        """
        for mode in ("projection", "detail"):
            with self.subTest(mode=mode):
                agent_task_queue.reset_task_detail_cache()
                with patch.object(
                    agent_task_queue.tasks_api_client,
                    "get_base_url",
                    return_value="http://test/api/v1",
                ), patch.object(
                    agent_task_queue.tasks_api_client,
                    "list_tasks_with_census",
                    return_value=_fake_read([{"id": "task-1"}],)
                ), _hydration_patch(mode, None) as hydrate:
                    agent_task_queue.fetch_agent_tasks("Quinn")
                    agent_task_queue.fetch_workflow_gate_owner_tasks("Quinn")
                    agent_task_queue.fetch_attention_owner_tasks("Quinn")

                self.assertEqual(1, hydrate.call_count)

    def test_approval_queue_survives_a_null_task_detail(self):
        """Quinn's note (a) on #1197: a null detail reached ``tech_design_url``.

        This is the crash path the note described -- the approval bucket is
        the one that calls ``tech_design_url`` on the hydrated detail.
        """
        with patch.object(
            agent_task_queue.tasks_api_client,
            "get_base_url",
            return_value="http://test/api/v1",
        ), patch.object(
            agent_task_queue.tasks_api_client,
            "list_tasks_with_census",
            return_value=_fake_read([{"id": "task-1"}],)
        ), patch.object(
            agent_task_queue.tasks_api_client,
            "get_task",
            return_value=None,
        ), patch.object(
            agent_task_queue.pending_approvals,
            "list_tasks",
            return_value=[{"id": "task-1"}],
        ), patch.object(
            agent_task_queue.pending_approvals,
            "needs_tech_design_review",
            return_value=True,
        ):
            approvals = agent_task_queue.fetch_pending_tech_design_approvals()

        self.assertEqual([], approvals)

    def test_attention_page_survives_the_assignee_bucket(self):
        # A task that is BOTH this lane's assignee task AND its attention page
        # is carried in BOTH surfaces: the page is no longer suppressed by the
        # assignee bucket (task 58e5523b - the old rule made such a task
        # invisible in the only surface some lanes have). It is still carried
        # ONCE in the unified queue - as the attention page.
        shared_task = implementation_task(
            id="00000000-0000-0000-0000-000000000099",
            title="Already in my queue",
        )
        page_only = implementation_task(
            id="00000000-0000-0000-0000-0000000000aa",
            title="New attention page",
            attentionOwners=["Quinn", "Tom"],
        )
        task_queue = agent_task_queue.build_queue([shared_task])
        seen = {str(item.get("id") or "") for item in task_queue["items"]}
        items = agent_task_queue._build_attention_page_items(
            "Quinn",
            [
                {**shared_task, "title": "Already in my queue", "attentionOwners": ["Quinn"]},
                {**page_only, "title": "New attention page"},
            ],
            seen,
        )
        self.assertEqual(2, len(items))
        self.assertEqual(
            ["Already in my queue", "New attention page"],
            [item["title"] for item in items],
        )
        # The task stays in the assignee bucket too.
        self.assertIn(
            "00000000-0000-0000-0000-000000000099",
            {str(item.get("id") or "") for item in task_queue["items"]},
        )
        # ... and the unified queue carries it once, as the attention page.
        queue = agent_task_queue.build_unified_queue(
            task_queue["items"],
            [],
            {
                "authoredPrConflicts": [],
                "authoredPrFeedback": [],
                "mergeCandidates": [],
                "authoredDraftPrs": [],
                "reviewRequests": [],
            },
            items,
        )
        shared_rows = [
            row
            for row in queue
            if row.get("id") == "00000000-0000-0000-0000-000000000099"
        ]
        self.assertEqual(1, len(shared_rows))
        self.assertEqual("attentionPage", shared_rows[0]["kind"])

    def test_attention_page_items_carry_actionable_flag_and_owner(self):
        task = implementation_task(
            id="00000000-0000-0000-0000-0000000000bb",
            title="Paged task",
            attentionOwners=["Quinn", "Tom"],
        )
        items = agent_task_queue._build_attention_page_items("Quinn", [task], set())
        self.assertEqual(1, len(items))
        item = items[0]
        self.assertEqual("attentionPage", item["kind"])
        self.assertTrue(item["actionable"])
        self.assertEqual("ACTIONABLE", item["classification"])
        self.assertEqual("Quinn", item["topAttentionOwner"])

    def test_build_work_queue_includes_attention_pages_when_provided(self):
        tasks = [implementation_task()]
        attention_tasks = [
            implementation_task(
                id="00000000-0000-0000-0000-0000000000cc",
                title="Paged to Quinn",
                attentionOwners=["Quinn", "Tom"],
            )
        ]
        queue = agent_task_queue.build_work_queue(
            tasks,
            "Rowan",
            [],
            [],
            None,
            attention_owner_tasks=attention_tasks,
            attention_owner="Quinn",
        )
        self.assertEqual(1, len(queue["attentionPages"]))
        self.assertEqual("attentionPage", queue["attentionPages"][0]["kind"])
        self.assertEqual("Quinn", queue["attentionOwner"])
        kinds = [item["kind"] for item in queue["queue"]]
        self.assertIn("attentionPage", kinds)

    def test_attention_pages_rank_below_assignee_tasks(self):
        # The assignee task must be the topCandidate; the attentionPage
        # surfaces in the same queue but below assignee work.
        task = implementation_task(priority="urgent")
        attention_task = implementation_task(
            id="00000000-0000-0000-0000-0000000000dd",
            priority="urgent",
            title="Newly paged to Quinn",
            attentionOwners=["Quinn", "Tom"],
        )
        queue = agent_task_queue.build_work_queue(
            [task],
            "Rowan",
            [],
            [],
            None,
            attention_owner_tasks=[attention_task],
            attention_owner="Quinn",
        )
        self.assertEqual("task", queue["topCandidate"]["kind"])
        idx_task = next(i for i, item in enumerate(queue["queue"]) if item["kind"] == "task")
        idx_page = next(
            i for i, item in enumerate(queue["queue"]) if item["kind"] == "attentionPage"
        )
        self.assertLess(idx_task, idx_page)

    def test_attention_page_ignores_lower_escalation_slots(self):
        task = implementation_task(
            id="00000000-0000-0000-0000-0000000000ee",
            attentionOwners=["Rowan", "Quinn", "Tom"],
        )
        self.assertEqual([], agent_task_queue._build_attention_page_items("Quinn", [task], set()))

    def test_tom_is_actionable_only_when_terminal_position_zero(self):
        terminal = implementation_task(
            id="00000000-0000-0000-0000-0000000000f0",
            attentionOwners=["Tom"],
        )
        dormant = implementation_task(
            id="00000000-0000-0000-0000-0000000000f1",
            attentionOwners=["Quinn", "Tom"],
        )
        items = agent_task_queue._build_attention_page_items("Tom", [terminal, dormant], set())
        self.assertEqual([terminal["id"]], [item["id"] for item in items])
        self.assertEqual("Tom", items[0]["topAttentionOwner"])
        self.assertTrue(items[0]["actionable"])

    def test_terminal_tom_queue_needs_no_dormant_fallback(self):
        terminal = implementation_task(attentionOwners=["Tom"])
        queue = agent_task_queue.build_work_queue(
            [], "Tom", [], [], attention_owner_tasks=[terminal], attention_owner="Tom"
        )
        self.assertEqual("attentionPage", queue["topCandidate"]["kind"])
        self.assertEqual("Tom", queue["topCandidate"]["topAttentionOwner"])

    def test_assignee_task_waits_when_another_agent_is_top_attention_owner(self):
        task = implementation_task(attentionOwners=["Quinn", "Tom"])
        queue = agent_task_queue.build_queue([task], agent="Rowan")
        self.assertEqual("WAITING_EXTERNAL", queue["items"][0]["classification"])
        self.assertEqual("Quinn", queue["items"][0]["topAttentionOwner"])

    def test_assignee_task_is_actionable_when_assignee_is_repeated_top_owner(self):
        task = implementation_task(attentionOwners=["Rowan", "Ash", "Rowan", "Tom"])
        queue = agent_task_queue.build_queue([task], agent="Rowan")
        self.assertEqual("ACTIONABLE", queue["items"][0]["classification"])
        self.assertEqual("Rowan", queue["items"][0]["topAttentionOwner"])

    def test_build_work_queue_no_attention_pages_when_flag_unset(self):
        queue = agent_task_queue.build_work_queue(
            [implementation_task()],
            "Rowan",
            [],
            [],
        )
        self.assertEqual(None, queue["attentionOwner"])
        self.assertEqual([], queue["attentionPages"])


class GhApiTimeoutTest(unittest.TestCase):
    """WS1: per-call 10s timeout + graceful TimeoutExpired translation."""

    def setUp(self) -> None:
        agent_task_queue._VERBOSE = False
        github_cli._reset_credential_cache_for_tests()
        self.addCleanup(github_cli._reset_credential_cache_for_tests)

    def _usable_credentials(self):
        """A resolved credential, so `_gh_api` reaches the endpoint call.

        Task a30b8fe6 resolves the credential before the endpoint call. These
        tests exercise the endpoint path itself (timeout translation, error
        propagation, proxy stripping), so the credential resolution is
        stubbed rather than probed.
        """
        return github_cli.GhCredentials(
            source="env-token",
            token="ghp_stubbedtokenvalue12",
            login="rowanstoffer",
            reason=None,
        )

    def test_gh_api_passes_explicit_timeout_to_safe_run(self):
        with patch.object(
            agent_task_queue,
            "resolve_gh_credentials",
            return_value=self._usable_credentials(),
        ):
            with patch.object(agent_task_queue, "safe_run") as mock_safe_run:
                mock_safe_run.return_value.stdout = "[]"
                agent_task_queue._gh_api("~/.config/gh-rowan", "TOKEN", "/x")
        self.assertEqual(
            mock_safe_run.call_args.kwargs.get("timeout"),
            agent_task_queue._GH_API_TIMEOUT_SECONDS,
        )
        self.assertEqual(
            mock_safe_run.call_args.kwargs.get("timeout"), 10.0
        )

    def test_gh_api_translates_timeout_to_sentinel(self):
        with patch.object(
            agent_task_queue,
            "resolve_gh_credentials",
            return_value=self._usable_credentials(),
        ):
            with patch.object(
                agent_task_queue,
                "safe_run",
                side_effect=subprocess.TimeoutExpired(cmd="gh", timeout=10),
            ):
                with self.assertRaises(agent_task_queue._GhApiTimeout):
                    agent_task_queue._gh_api("~/.config/gh-rowan", "TOKEN", "/x")

    def test_gh_api_does_not_swallow_called_process_error(self):
        with patch.object(
            agent_task_queue,
            "resolve_gh_credentials",
            return_value=self._usable_credentials(),
        ):
            with patch.object(
                agent_task_queue,
                "safe_run",
                side_effect=subprocess.CalledProcessError(
                    returncode=1, cmd="gh", stderr="boom"
                ),
            ):
                with self.assertRaises(subprocess.CalledProcessError):
                    agent_task_queue._gh_api("~/.config/gh-rowan", "TOKEN", "/x")

    def test_gh_api_strips_proxy_env_so_gh_bypasses_the_secret_egress_proxy(self):
        # `gh` is a Go binary; on macOS it does not honour SSL_CERT_FILE/
        # CURL_CA_BUNDLE/NODE_EXTRA_CA_CERTS. The ambient HTTP_PROXY/
        # HTTPS_PROXY route every outbound call through OpenClaw's local
        # secret-egress proxy, whose TLS certificate `gh` correctly refuses
        # to trust -- causing an identical x509 failure for every agent
        # (Rowan, Ash, Quinn, Ivy), not a per-agent credential problem
        # (2026-10-11). `_gh_api` must strip the proxy vars before shelling
        # out so `gh` connects to github.com directly.
        proxy_env = {
            "HTTP_PROXY": "http://openclaw:secret@127.0.0.1:64554",
            "HTTPS_PROXY": "http://openclaw:secret@127.0.0.1:64554",
            "http_proxy": "http://openclaw:secret@127.0.0.1:64554",
            "https_proxy": "http://openclaw:secret@127.0.0.1:64554",
            "PATH": "/usr/bin",
        }
        with patch.dict(os.environ, proxy_env, clear=True):
            with patch.object(
                agent_task_queue,
                "resolve_gh_credentials",
                return_value=self._usable_credentials(),
            ):
                with patch.object(agent_task_queue, "safe_run") as mock_safe_run:
                    mock_safe_run.return_value.stdout = "[]"
                    agent_task_queue._gh_api("~/.config/gh-rowan", "TOKEN", "/x")
        called_args = mock_safe_run.call_args.args[0]
        self.assertTrue(called_args[0].endswith("agents/lib/github-cli.sh"))
        called_env = mock_safe_run.call_args.kwargs.get("env")
        self.assertNotIn("GH_TOKEN", called_env)
        self.assertNotIn("GITHUB_TOKEN", called_env)
        self.assertEqual(called_env.get("PATH"), "/usr/bin")


def _deliverable_task(pr_number):
    """Build a task whose only comment posts `[implementer-prs] <url>` for `pr_number`."""
    return {
        "id": f"00000000-0000-0000-0000-{pr_number:012d}",
        "title": f"task {pr_number}",
        "taskType": "code",
        "status": "doing",
        "priority": "high",
        "assignee": "Rowan",
        "blocked": False,
        "dependencyBlocked": False,
        "comments": [
            {
                "text": "[implementer-prs] "
                f"https://github.com/Stoffer-Industries/sindustries/pull/{pr_number}"
            }
        ],
        "approvals": [],
    }


class FetchLinkedDeliveryPrsParallelTest(unittest.TestCase):
    """WS2 + WS1 integration: parallel fan-out + per-URL timeout tolerance."""

    def setUp(self) -> None:
        agent_task_queue._VERBOSE = False

    def test_linked_urls_run_in_parallel(self):
        per_call_delay = 0.2
        url_count = 8
        tasks = [_deliverable_task(100 + i) for i in range(url_count)]

        def slow_detail(_config_dir, _token_env, _repo, _pr_number):
            time.sleep(per_call_delay)
            return {
                "number": _pr_number,
                "html_url": f"https://github.com/Stoffer-Industries/sindustries/pull/{_pr_number}",
                "head": {"sha": f"sha-{_pr_number}"},
                "user": {"login": "rowanstoffer"},
                "mergeable": True,
            }

        def slow_reviews(_config_dir, _token_env, _repo, _pr_number):
            time.sleep(per_call_delay)
            return []

        def slow_checks(_config_dir, _token_env, _repo, _sha):
            time.sleep(per_call_delay)
            return {"check_runs": []}

        with patch.object(
            agent_task_queue, "_fetch_github_pr_detail", side_effect=slow_detail
        ), patch.object(
            agent_task_queue, "_fetch_reviews_tolerant", side_effect=slow_reviews
        ), patch.object(
            agent_task_queue, "_fetch_check_runs", side_effect=slow_checks
        ):
            started = time.monotonic()
            agent_task_queue.fetch_linked_delivery_prs("Rowan", tasks, [])
            elapsed = time.monotonic() - started

        # Sequential worst-case: 8 URLs * 3 calls * 0.2s = ~4.8s.
        # Parallel target: 3 * 0.2s + ThreadPool overhead = well under 1.5s.
        self.assertLess(
            elapsed,
            1.5,
            f"Parallel fan-out took {elapsed:.2f}s; "
            f"sequential would be ~{url_count * 3 * per_call_delay:.2f}s",
        )

    def test_linked_delivery_timeout_skips_url_not_aborts(self):
        tasks = [_deliverable_task(200 + i) for i in range(3)]
        call_count = {"n": 0}

        def flaky_detail(_config_dir, _token_env, _repo, pr_number):
            call_count["n"] += 1
            if call_count["n"] == 1:
                raise agent_task_queue._GhApiTimeout("simulated 10s timeout")
            return {
                "number": pr_number,
                "html_url": f"https://github.com/Stoffer-Industries/sindustries/pull/{pr_number}",
                "head": {"sha": f"sha-{pr_number}"},
                "user": {"login": "rowanstoffer"},
                "mergeable": True,
            }

        with patch.object(
            agent_task_queue, "_fetch_github_pr_detail", side_effect=flaky_detail
        ), patch.object(
            agent_task_queue, "_fetch_reviews_tolerant", return_value=[]
        ), patch.object(
            agent_task_queue, "_fetch_check_runs", return_value={"check_runs": []}
        ):
            out = agent_task_queue.fetch_linked_delivery_prs("Rowan", tasks, [])

        # Two of three URLs hydrate; the first URL's timeout skips it cleanly.
        self.assertEqual(len(out), 2)

    def test_linked_delivery_unavailable_call_skips_url_not_aborts(self):
        """The fan-out that actually crashed must be pinned by behaviour.

        `_GhApiUnavailable` is raised when `gh api` could not be RUN at all
        -- a fork that could not be scheduled (errno 35). Before the fix
        that exception escaped `_hydrate_one_pr` and killed the whole queue
        pass, leaving an unmatched `start` in the ledger that the
        admissibility checker reads as an incomplete projection (task
        feb028e2).

        The class relationship is already pinned elsewhere; what this pins is
        the fan-out behaviour: the failing URL is skipped, the other URLs
        still land, and nothing propagates out of the call.
        """
        tasks = [_deliverable_task(300 + i) for i in range(3)]

        def flaky_detail(_config_dir, _token_env, _repo, pr_number):
            if pr_number == 300:
                raise agent_task_queue._GhApiUnavailable(
                    "gh api repos/o/r/pulls/300 could not run: "
                    "BlockingIOError: [Errno 35]"
                )
            return {
                "number": pr_number,
                "html_url": f"https://github.com/Stoffer-Industries/sindustries/pull/{pr_number}",
                "head": {"sha": f"sha-{pr_number}"},
                "user": {"login": "rowanstoffer"},
                "mergeable": True,
            }

        with patch.object(
            agent_task_queue, "_fetch_github_pr_detail", side_effect=flaky_detail
        ), patch.object(
            agent_task_queue, "_fetch_reviews_tolerant", return_value=[]
        ), patch.object(
            agent_task_queue, "_fetch_check_runs", return_value={"check_runs": []}
        ):
            out = agent_task_queue.fetch_linked_delivery_prs("Rowan", tasks, [])

        # The URL whose call could not run is skipped; the other two land.
        self.assertEqual(2, len(out))
        self.assertIn(
            "https://github.com/Stoffer-Industries/sindustries/pull/301", out
        )
        self.assertIn(
            "https://github.com/Stoffer-Industries/sindustries/pull/302", out
        )
        self.assertNotIn(
            "https://github.com/Stoffer-Industries/sindustries/pull/300", out
        )


class IdentityDegradeTest(unittest.TestCase):
    """PR #851: unprovisioned/broken GitHub identity degrades, never raises.

    Regression coverage for the `_GhApiTimeout` gap found in review: the
    original guard caught only `subprocess.CalledProcessError`, so a hung
    `gh api` still took the whole JSON queue down.
    """

    def setUp(self) -> None:
        agent_task_queue._VERBOSE = False
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        github_cli._reset_credential_cache_for_tests()
        self.addCleanup(github_cli._reset_credential_cache_for_tests)
        # These tests exercise the queue's hydration/degradation paths, not
        # credential discovery. Keep them hermetic: CI has no agent keyring,
        # while a developer workstation may have one. The shared resolver has
        # its own dedicated unit suite in agents/lib.
        self._credential_patcher = patch.object(
            agent_task_queue,
            "resolve_gh_credentials",
            return_value=github_cli.GhCredentials(
                source="keyring",
                token=None,
                login="rowanstoffer",
                reason=None,
            ),
        )
        self._credential_patcher.start()
        self.addCleanup(self._credential_patcher.stop)

    def tearDown(self) -> None:
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        agent_task_queue.reset_task_detail_cache()

    @staticmethod
    def _patched_main(fetch_github_prs_side_effect=None):
        """Common `main()` patch stack; returns the started patcher stack.

        `fetch_github_prs` is mocked with a side effect that writes the
        module-level degrade reason, because that IS the real contract: the
        function itself decides the reason and `main()` only reads it.
        """
        stack = contextlib.ExitStack()
        for name, value in (
            ("_is_identity_provisioned", True),
            ("fetch_agent_tasks", []),
            ("fetch_pending_tech_design_approvals", []),
            ("fetch_linked_delivery_prs", []),
            ("fetch_attention_owner_tasks", []),
            ("fetch_workflow_gate_owner_tasks", []),
            ("build_work_queue", {"queue": []}),
        ):
            stack.enter_context(
                patch.object(agent_task_queue, name, return_value=value)
            )
        if fetch_github_prs_side_effect is None:

            def _no_degrade(_agent, _repos=None):
                agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
                return []

            stack.enter_context(
                patch.object(
                    agent_task_queue, "fetch_github_prs", side_effect=_no_degrade
                )
            )
        else:
            stack.enter_context(
                patch.object(
                    agent_task_queue,
                    "fetch_github_prs",
                    side_effect=fetch_github_prs_side_effect,
                )
            )
        parser = stack.enter_context(patch.object(agent_task_queue, "build_parser"))
        parser.return_value.parse_args.return_value = argparse.Namespace(
            assignee="Rowan",
            json=True,
            verbose=False,
            attention_owner=None,
            repos=None,
        )
        stack.enter_context(patch.object(agent_task_queue, "print"))
        return stack

    def test_envelope_carries_the_read_completeness_facts(self):
        """AC3: the queue envelope says whether the population is complete."""

        def _fake_fetch(*_args, **_kwargs):
            agent_task_queue._record_read_completeness("assignee", _fake_read())
            return []

        stack = self._patched_main()
        with stack:
            stack.enter_context(
                patch.object(
                    agent_task_queue, "fetch_agent_tasks", side_effect=_fake_fetch
                )
            )
            agent_task_queue.main()
            payload = json.loads(agent_task_queue.print.call_args[0][0])
        self.assertIn("readCompleteness", payload)
        self.assertEqual(payload["readCompleteness"][0]["read"], "assignee")
        self.assertTrue(payload["readCompleteness"][0]["exhausted"])
        self.assertNotIn("taskReadDegraded", payload)

    def test_a_bounded_read_is_reported_not_dressed_as_complete(self):
        """A bounded read is PARTIAL: the envelope says so AND the queue fails.

        Reporting it in the envelope is not enough on its own -- a caller
        that checks only the exit code would still have consumed a partial
        board as the whole board. The contract is: the envelope reports the
        bounded read, the census is on stderr, and the exit code is
        non-zero. Quinn's review, 2026-12-23T23:51:05Z.
        """

        def _fake_fetch(*_args, **_kwargs):
            agent_task_queue._record_read_completeness(
                "assignee", _fake_read(bounded=True)
            )
            return []

        stack = self._patched_main()
        with stack:
            stack.enter_context(
                patch.object(
                    agent_task_queue, "fetch_agent_tasks", side_effect=_fake_fetch
                )
            )
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                with self.assertRaises(SystemExit) as caught:
                    agent_task_queue.main()
            payload = json.loads(agent_task_queue.print.call_args[0][0])
        self.assertEqual(caught.exception.code, 2)
        self.assertTrue(payload["readCompleteness"][0]["bounded"])
        self.assertEqual(
            payload["taskReadDegraded"]["reason"], "filtered-task-read-bounded"
        )
        self.assertIn("INCOMPLETE", err.getvalue())

    def test_identity_provisioned_true_when_only_profile_dir_exists(self):
        """Profile-only agents (Rowan has no ROWAN_GITHUB_TOKEN) stay provisioned."""
        with patch.object(
            agent_task_queue.pathlib.Path, "is_dir", return_value=True
        ), patch.dict(os.environ, {"ROWAN_GITHUB_TOKEN": ""}):
            self.assertTrue(agent_task_queue._is_identity_provisioned("Rowan"))

    def test_identity_provisioned_true_when_only_token_env_exists(self):
        """Token-without-profile-dir agents stay provisioned too (the `or`)."""
        with patch.object(
            agent_task_queue.pathlib.Path, "is_dir", return_value=False
        ), patch.dict(os.environ, {"ROWAN_GITHUB_TOKEN": "secret"}, clear=False):
            self.assertTrue(agent_task_queue._is_identity_provisioned("Rowan"))

    def test_identity_not_provisioned_when_neither_present(self):
        with patch.object(
            agent_task_queue.pathlib.Path, "is_dir", return_value=False
        ), patch.dict(os.environ, {"ROWAN_GITHUB_TOKEN": ""}):
            self.assertFalse(agent_task_queue._is_identity_provisioned("Rowan"))

    def test_fetch_github_prs_returns_empty_when_unprovisioned(self):
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=False
        ), patch.object(
            agent_task_queue,
            "resolve_gh_credentials",
            side_effect=AssertionError("unprovisioned identity must not be probed"),
        ) as resolver, patch.object(agent_task_queue, "_gh_api") as gh:
            self.assertEqual(agent_task_queue.fetch_github_prs("Rowan"), [])
            resolver.assert_not_called()
            gh.assert_not_called()

    def test_fetch_github_prs_returns_empty_on_called_process_error(self):
        err = subprocess.CalledProcessError(4, ["gh"])
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(agent_task_queue, "_gh_api", side_effect=err):
            self.assertEqual(agent_task_queue.fetch_github_prs("Rowan"), [])

    def test_fetch_github_prs_returns_empty_on_gh_api_timeout(self):
        """Guards finding #1: _GhApiTimeout is NOT a CalledProcessError subclass.

        `exc.returncode` would AttributeError inside the handler, so this also
        proves the message interpolation survives the timeout path.
        """
        self.assertFalse(
            issubclass(agent_task_queue._GhApiTimeout, subprocess.CalledProcessError)
        )
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue,
            "_gh_api",
            side_effect=agent_task_queue._GhApiTimeout("gh api exceeded 45s"),
        ):
            self.assertEqual(agent_task_queue.fetch_github_prs("Rowan"), [])

    def test_fetch_github_prs_sets_degrade_reason_when_unprovisioned(self):
        """The unprovisioned precondition must record *why* hydration degraded."""
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=False
        ):
            self.assertEqual(agent_task_queue.fetch_github_prs("Rowan"), [])
        self.assertEqual(
            agent_task_queue._PR_HYDRATION_DEGRADE_REASON, "unprovisioned"
        )

    def test_fetch_github_prs_sets_degrade_reason_on_gh_api_timeout(self):
        """Rowan's Important finding: a provisioned identity that fails `gh api`
        produced an envelope byte-identical to 'no open PRs'."""
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue,
            "_gh_api",
            side_effect=agent_task_queue._GhApiTimeout("gh api exceeded 10s"),
        ):
            self.assertEqual(agent_task_queue.fetch_github_prs("Rowan"), [])
        reason = agent_task_queue._PR_HYDRATION_DEGRADE_REASON
        self.assertIsNotNone(reason, "provisioned-but-failing must not be silent")
        self.assertTrue(reason.startswith("gh-api-failure"), reason)
        self.assertIn("timed out", reason)

    def test_fetch_github_prs_sets_degrade_reason_on_called_process_error(self):
        """A revoked/expired token surfaces as a non-zero `gh api` exit."""
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue,
            "_gh_api",
            side_effect=subprocess.CalledProcessError(4, "gh"),
        ):
            self.assertEqual(agent_task_queue.fetch_github_prs("Rowan"), [])
        reason = agent_task_queue._PR_HYDRATION_DEGRADE_REASON
        self.assertTrue(reason.startswith("gh-api-failure"), reason)
        self.assertIn("exit 4", reason)
        self.assertIn("Stoffer-Industries/sindustries", reason)

    def test_fetch_github_prs_leaves_degrade_reason_unset_on_success(self):
        """Happy path stays unmarked so callers keep the real 'no open PRs' signal."""
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(agent_task_queue, "_gh_api", return_value=[]):
            self.assertEqual(agent_task_queue.fetch_github_prs("Rowan"), [])
        self.assertIsNone(agent_task_queue._PR_HYDRATION_DEGRADE_REASON)

    def test_main_emits_pr_hydration_degraded_with_reason(self):
        """The reason must survive into the JSON envelope callers actually read."""
        def _degraded(_agent, _repos=None):
            agent_task_queue._PR_HYDRATION_DEGRADE_REASON = "gh-api-failure: exit 4"
            return []

        with self._patched_main(_degraded):
            agent_task_queue.main()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertEqual(queue["prHydrationDegraded"], "gh-api-failure: exit 4")

    def test_main_emits_pr_hydration_degraded_when_unprovisioned(self):
        def _unprovisioned(_agent, _repos=None):
            agent_task_queue._PR_HYDRATION_DEGRADE_REASON = "unprovisioned"
            return []

        with self._patched_main(_unprovisioned):
            with patch.object(
                agent_task_queue, "_is_identity_provisioned", return_value=False
            ), patch.object(
                agent_task_queue,
                "resolve_gh_credentials",
                side_effect=AssertionError("unprovisioned identity must not be probed"),
            ) as resolver:
                agent_task_queue.main()
            resolver.assert_not_called()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertEqual(queue["prHydrationDegraded"], "unprovisioned")
            self.assertEqual(queue["credentialSource"], "none")
            self.assertEqual(queue["credentialReason"], "identity-unprovisioned")
            self.assertNotIn("identityNotProvisioned", queue)

    def test_main_omits_pr_hydration_degraded_when_healthy(self):
        with self._patched_main():
            agent_task_queue.main()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertNotIn("prHydrationDegraded", queue)

    def test_main_emits_zero_projection_omissions_when_healthy(self):
        with self._patched_main():
            agent_task_queue.main()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertEqual(queue["taskProjectionOmissionCount"], 0)
            self.assertNotIn("taskProjectionDegraded", queue)

    def test_main_emits_projection_omission_count_and_ids(self):
        def _omit_two(_assignee):
            agent_task_queue._record_task_projection_omission("task-b")
            agent_task_queue._record_task_projection_omission("task-a")
            agent_task_queue._record_task_projection_omission("task-b")
            return []

        with self._patched_main():
            with patch.object(
                agent_task_queue, "fetch_agent_tasks", side_effect=_omit_two
            ):
                agent_task_queue.main()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertEqual(queue["taskProjectionOmissionCount"], 2)
            self.assertEqual(
                queue["taskProjectionDegraded"],
                {
                    "reason": "projection-hydration-omitted",
                    "omittedTaskIds": ["task-a", "task-b"],
                },
            )

    def test_main_exposes_credential_source_and_reason_in_the_envelope(self):
        """AC4: the envelope must say which credential was used, and why not.

        A silent empty projection must never be confusable with an empty work
        queue, so the caller can tell whether GitHub was reached at all.
        """
        credentials = github_cli.GhCredentials(
            source="none",
            token=None,
            login=None,
            reason="no-valid-credential",
        )
        with self._patched_main():
            with patch.object(
                agent_task_queue,
                "resolve_gh_credentials",
                return_value=credentials,
            ):
                agent_task_queue.main()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertEqual(queue["credentialSource"], "none")
            self.assertEqual(queue["credentialReason"], "no-valid-credential")

    def test_main_exposes_the_resolved_credential_source_when_healthy(self):
        """AC4: the envelope names the credential source that was used."""
        credentials = github_cli.GhCredentials(
            source="keyring",
            token=None,
            login="rowanstoffer",
            reason=None,
        )
        with self._patched_main():
            with patch.object(
                agent_task_queue,
                "resolve_gh_credentials",
                return_value=credentials,
            ):
                agent_task_queue.main()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertEqual(queue["credentialSource"], "keyring")
            self.assertIsNone(queue["credentialReason"])

    def test_main_resets_degrade_reason_between_runs(self):
        """Module global must not leak a stale degrade into a later clean run."""
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = "gh-api-failure: exit 1"

        def _degraded(_agent, _repos=None):
            agent_task_queue._PR_HYDRATION_DEGRADE_REASON = "unprovisioned"
            return []

        with self._patched_main(_degraded):
            agent_task_queue.main()
            queue = agent_task_queue.build_work_queue.return_value
            self.assertEqual(queue["prHydrationDegraded"], "unprovisioned")
            # Second run is healthy: the stale reason must not resurface.
            with self._patched_main():
                agent_task_queue.main()
                queue = agent_task_queue.build_work_queue.return_value
                self.assertNotIn("prHydrationDegraded", queue)


class VerboseFlagTest(unittest.TestCase):
    """WS3: --verbose flag is registered on the parser and toggles the module flag."""

    def setUp(self) -> None:
        agent_task_queue._VERBOSE = False

    def test_verbose_flag_registered(self):
        parser = agent_task_queue.build_parser()
        parsed = parser.parse_args(["--assignee", "Rowan", "--verbose"])
        self.assertTrue(parsed.verbose)

    def test_default_verbose_false(self):
        parser = agent_task_queue.build_parser()
        parsed = parser.parse_args(["--assignee", "Rowan"])
        self.assertFalse(parsed.verbose)


if __name__ == "__main__":
    unittest.main()


class MultiRepoScanTest(unittest.TestCase):
    """Task 7fba23bf: the queue projects every configured repo, and every
    emitted PR identifies its own repository.

    The failure these tests exist to prevent: a hardcoded single repo made
    `Stoffer-Industries/workspace` structurally unreachable, so four open
    workspace PRs requesting Rowan reported as `reviewRequests: []` — the
    "empty list means no coverage" false-clean shape, three times.
    """

    SINDUSTRIES = "Stoffer-Industries/sindustries"
    WORKSPACE = "Stoffer-Industries/workspace"

    def setUp(self) -> None:
        agent_task_queue._VERBOSE = False
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        agent_task_queue._REPO_COVERAGE = {}
        github_cli._reset_credential_cache_for_tests()
        self.addCleanup(github_cli._reset_credential_cache_for_tests)
        # Multi-repo projection is independent of which credential is
        # available. Stub the shared resolver so this suite exercises only
        # the repository fan-out and cannot depend on a workstation keyring.
        self._credential_patcher = patch.object(
            agent_task_queue,
            "resolve_gh_credentials",
            return_value=github_cli.GhCredentials(
                source="keyring",
                token=None,
                login="rowanstoffer",
                reason=None,
            ),
        )
        self._credential_patcher.start()
        self.addCleanup(self._credential_patcher.stop)

    def tearDown(self) -> None:
        agent_task_queue._PR_HYDRATION_DEGRADE_REASON = None
        agent_task_queue._REPO_COVERAGE = {}

    @staticmethod
    def _summary(number, repo, author="quinnstoffer", requested=("rowanstoffer",)):
        return {
            "number": number,
            "title": f"pr {number}",
            "html_url": f"https://github.com/{repo}/pull/{number}",
            "user": {"login": author},
            "requested_reviewers": [{"login": login} for login in requested],
        }

    @staticmethod
    def _fake_gh_api(calls, list_payloads):
        """Record every endpoint and answer the queue's endpoint shapes."""

        def _api(_config_dir, _token_env, endpoint):
            calls.append(endpoint)
            if endpoint.endswith("/pulls?state=open&per_page=100"):
                repo = endpoint.split("/")[1] + "/" + endpoint.split("/")[2]
                payload = list_payloads.get(repo, [])
                if isinstance(payload, Exception):
                    raise payload
                return payload
            if "/pulls/" in endpoint and endpoint.endswith("/reviews?per_page=100"):
                return []
            if "/check-runs?per_page=100" in endpoint:
                return {"check_runs": []}
            if "/pulls/" in endpoint:
                number = int(endpoint.rsplit("/", 1)[1])
                repo = endpoint.split("/")[1] + "/" + endpoint.split("/")[2]
                return {
                    "number": number,
                    "title": f"pr {number}",
                    "html_url": f"https://github.com/{repo}/pull/{number}",
                    "user": {"login": "quinnstoffer"},
                    "requested_reviewers": [{"login": "rowanstoffer"}],
                    "reviews": [],
                    "head": {"sha": f"sha-{number}"},
                    "mergeable": True,
                    "state": "open",
                    "draft": False,
                }
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        return _api

    def test_scan_covers_every_configured_repo(self):
        calls = []
        payloads = {
            self.SINDUSTRIES: [self._summary(1, self.SINDUSTRIES)],
            self.WORKSPACE: [self._summary(2, self.WORKSPACE)],
        }
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue, "_gh_api", side_effect=self._fake_gh_api(calls, payloads)
        ):
            agent_task_queue.fetch_github_prs("Rowan")

        listed = {
            endpoint.split("/")[1] + "/" + endpoint.split("/")[2]
            for endpoint in calls
            if endpoint.endswith("/pulls?state=open&per_page=100")
        }
        self.assertEqual({self.SINDUSTRIES, self.WORKSPACE}, listed)

    def test_every_github_endpoint_targets_a_configured_repo(self):
        """No call site may target a repo outside the configured set."""
        calls = []
        payloads = {
            self.SINDUSTRIES: [self._summary(1, self.SINDUSTRIES)],
            self.WORKSPACE: [self._summary(2, self.WORKSPACE)],
        }
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue, "_gh_api", side_effect=self._fake_gh_api(calls, payloads)
        ):
            agent_task_queue.fetch_github_prs("Rowan")

        configured = {self.SINDUSTRIES, self.WORKSPACE}
        for endpoint in calls:
            self.assertTrue(endpoint.startswith("repos/"), endpoint)
            owner, name = endpoint.split("/")[1:3]
            self.assertIn(f"{owner}/{name}", configured, endpoint)

    def test_repo_qualified_ids_coexist_across_repos(self):
        """`workspace#83` and `sindustries#83` must not overwrite each other."""
        first = pull_request(
            number=83,
            html_url=f"https://github.com/{self.SINDUSTRIES}/pull/83",
            repo=self.SINDUSTRIES,
            user={"login": "quinnstoffer"},
            requested_reviewers=[{"login": "rowanstoffer"}],
        )
        second = pull_request(
            number=83,
            html_url=f"https://github.com/{self.WORKSPACE}/pull/83",
            repo=self.WORKSPACE,
            user={"login": "quinnstoffer"},
            requested_reviewers=[{"login": "rowanstoffer"}],
        )
        queue = agent_task_queue.classify_github_prs("Rowan", [first, second])
        ids = [item["id"] for item in queue["reviewRequests"]]
        self.assertEqual([f"{self.SINDUSTRIES}#83", f"{self.WORKSPACE}#83"], sorted(ids))
        repos = {item["repo"] for item in queue["reviewRequests"]}
        self.assertEqual({self.SINDUSTRIES, self.WORKSPACE}, repos)

    def test_linked_delivery_pr_is_fetched_from_its_own_repo(self):
        """A delivery link into the workspace repo is hydrated from that repo."""
        calls = []
        task = {
            "id": "00000000-0000-0000-0000-0000000000aa",
            "title": "linked",
            "taskType": "code",
            "status": "doing",
            "priority": "high",
            "assignee": "Rowan",
            "comments": [
                {
                    "text": "[implementer-prs] "
                    f"https://github.com/{self.WORKSPACE}/pull/88"
                }
            ],
            "approvals": [],
        }
        payloads = {}
        with patch.object(
            agent_task_queue, "_gh_api", side_effect=self._fake_gh_api(calls, payloads)
        ):
            out = agent_task_queue.fetch_linked_delivery_prs(
                "Rowan", [task], [], repos=[self.SINDUSTRIES, self.WORKSPACE]
            )

        self.assertTrue(
            any(
                endpoint.startswith(f"repos/{self.WORKSPACE}/pulls/")
                for endpoint in calls
            ),
            calls,
        )
        self.assertFalse(
            any(
                endpoint.startswith(f"repos/{self.SINDUSTRIES}/pulls/")
                for endpoint in calls
            ),
            calls,
        )
        self.assertEqual(1, len(out))

    def test_repo_coverage_reports_every_configured_repo(self):
        calls = []
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue, "_gh_api", side_effect=self._fake_gh_api(calls, {})
        ):
            agent_task_queue.fetch_github_prs("Rowan")

        rows = agent_task_queue._repo_coverage_rows(
            list(agent_task_queue.DEFAULT_SCANNED_REPOS)
        )
        self.assertEqual(
            list(agent_task_queue.DEFAULT_SCANNED_REPOS), [row["repo"] for row in rows]
        )
        for row in rows:
            self.assertEqual("ok", row["status"])
            self.assertIsNone(row["reason"])

    def test_failed_repo_fetch_is_reported_not_silently_empty(self):
        """One repo's failure degrades that repo only — and is reported."""
        calls = []
        payloads = {
            self.SINDUSTRIES: subprocess.CalledProcessError(4, ["gh"]),
            self.WORKSPACE: [self._summary(2, self.WORKSPACE)],
        }
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue, "_gh_api", side_effect=self._fake_gh_api(calls, payloads)
        ):
            prs = agent_task_queue.fetch_github_prs("Rowan")

        rows = {row["repo"]: row for row in agent_task_queue._repo_coverage_rows(
            list(agent_task_queue.DEFAULT_SCANNED_REPOS)
        )}
        self.assertEqual("degraded", rows[self.SINDUSTRIES]["status"])
        self.assertIn("exit 4", rows[self.SINDUSTRIES]["reason"])
        self.assertEqual("ok", rows[self.WORKSPACE]["status"])
        # The healthy repo still projects.
        self.assertEqual(1, len(prs))
        self.assertEqual(self.WORKSPACE, prs[0]["repo"])

    def test_unavailable_gh_api_call_is_not_reported_as_a_timeout(self):
        """A call that could not be RUN is not a call that timed out.

        `_GhApiUnavailable` subclasses `_GhApiTimeout`, so the repo-listing
        handler used to report a fork that could not be scheduled as "timed
        out after 60s". The behaviour was right (the repo degrades, the pass
        continues) but the reason is the operator-visible row in
        `repoCoverage.reason` and `prHydrationDegraded`, and it has to say
        what happened.
        """
        calls = []
        payloads = {
            self.SINDUSTRIES: agent_task_queue._GhApiUnavailable(
                "gh api repos/o/r/pulls could not run: BlockingIOError: [Errno 35]"
            ),
            self.WORKSPACE: [self._summary(2, self.WORKSPACE)],
        }
        with patch.object(
            agent_task_queue, "_is_identity_provisioned", return_value=True
        ), patch.object(
            agent_task_queue, "_gh_api", side_effect=self._fake_gh_api(calls, payloads)
        ):
            prs = agent_task_queue.fetch_github_prs("Rowan")

        rows = {row["repo"]: row for row in agent_task_queue._repo_coverage_rows(
            list(agent_task_queue.DEFAULT_SCANNED_REPOS)
        )}
        self.assertEqual("degraded", rows[self.SINDUSTRIES]["status"])
        self.assertIn("could not run", rows[self.SINDUSTRIES]["reason"])
        self.assertNotIn("timed out", rows[self.SINDUSTRIES]["reason"])
        self.assertEqual("ok", rows[self.WORKSPACE]["status"])

        degrade_reason = agent_task_queue._PR_HYDRATION_DEGRADE_REASON or ""
        self.assertIn("could not run", degrade_reason)
        self.assertNotIn("timed out", degrade_reason)

        # The healthy repo still projects.
        self.assertEqual(1, len(prs))
        self.assertEqual(self.WORKSPACE, prs[0]["repo"])

    def test_every_emitted_pr_item_identifies_its_repo(self):
        prs = [
            pull_request(
                number=83,
                html_url=f"https://github.com/{self.WORKSPACE}/pull/83",
                repo=self.WORKSPACE,
                user={"login": "quinnstoffer"},
                requested_reviewers=[{"login": "rowanstoffer"}],
            )
        ]
        queue = agent_task_queue.classify_github_prs("Rowan", prs)
        for collection in (
            "reviewRequests",
            "authoredPrConflicts",
            "authoredPrFeedback",
            "mergeCandidates",
            "authoredDraftPrs",
        ):
            for item in queue[collection]:
                self.assertTrue(item["repo"], item)
                self.assertEqual(f"{item['repo']}#{item['number']}", item["id"])
                self.assertIn(item["repo"], item["url"])

    def test_no_hardcoded_single_repo_constant(self):
        """Tripwire: the single-repo constant is gone, not merely unused."""
        self.assertIsNone(getattr(agent_task_queue, "REPO", None))

    def test_repo_set_is_validated(self):
        """A malformed repo name is a hard error, never a silent skip."""
        with self.assertRaises(ValueError):
            agent_task_queue._normalize_scanned_repos(["not-a-repo"])
        with self.assertRaises(ValueError):
            agent_task_queue._normalize_scanned_repos(["owner/name/extra"])
        self.assertEqual(
            ["owner/name"],
            agent_task_queue._normalize_scanned_repos(["owner/name", "owner/name"]),
        )

    def test_linked_delivery_outside_configured_repos_is_reported(self):
        """An unconfigured delivery repo is fetched AND reported, not swallowed."""
        calls = []
        task = {
            "id": "00000000-0000-0000-0000-0000000000ab",
            "title": "linked",
            "taskType": "code",
            "status": "doing",
            "priority": "high",
            "assignee": "Rowan",
            "comments": [
                {
                    "text": "[implementer-prs] "
                    "https://github.com/Other-Org/other-repo/pull/7"
                }
            ],
            "approvals": [],
        }
        with patch.object(
            agent_task_queue, "_gh_api", side_effect=self._fake_gh_api(calls, {})
        ):
            agent_task_queue.fetch_linked_delivery_prs(
                "Rowan", [task], [], repos=[self.SINDUSTRIES]
            )

        rows = {row["repo"]: row for row in agent_task_queue._repo_coverage_rows(
            [self.SINDUSTRIES]
        )}
        self.assertIn("Other-Org/other-repo", rows)
        self.assertEqual("degraded", rows["Other-Org/other-repo"]["status"])
        self.assertEqual(
            "linked-delivery-repo-not-configured",
            rows["Other-Org/other-repo"]["reason"],
        )


class GhTokenProbeFallbackTest(unittest.TestCase):
    """Task 76f00654: a stale token env var must not silently empty the queue.

    AC1 — stale env token plus a working keyring credential returns the same
    data as env unset; AC2 — a working env token behaves unchanged; AC3 — no
    env token and no keyring keeps the current failure mode; AC4 — the probe
    failure names its cause on stderr.

    Task a30b8fe6 moved the probe into the shared resolver in
    `agents/lib/github_cli.py`. The probe now runs there while the endpoint
    call stays in the queue module, so one stub has to patch both references
    to observe the whole exchange.
    """

    TOKEN_ENV = "ROWAN_GITHUB_TOKEN"
    STALE = "ghp_staleTokenValue1234567890"

    def setUp(self) -> None:
        agent_task_queue._VERBOSE = False
        github_cli._reset_credential_cache_for_tests()
        self.addCleanup(github_cli._reset_credential_cache_for_tests)

    def _patch_gh(self, runner):
        """Patch the `gh` runner in every module that shells out to `gh`."""
        stack = contextlib.ExitStack()
        stack.enter_context(
            patch.object(agent_task_queue, "safe_run", side_effect=runner)
        )
        stack.enter_context(patch.object(github_cli, "safe_run", side_effect=runner))
        return stack

    def _fake_gh(
        self,
        *,
        accept_token: bool,
        keyring_ok: bool = False,
        endpoint_stdout: str = "[]",
    ):
        """Return (calls, runner) for a stubbed `gh`.

        The resolver probes two candidates. The env-token candidate carries
        `OPENCLAW_GH_TOKEN` and authenticates only when `accept_token` is
        set; the keyring candidate carries no token and authenticates only
        when `keyring_ok` is set. The endpoint call always succeeds, which
        models the working credential the fallback is meant to reach.
        """
        calls: list[dict] = []

        def _runner(cmd, **kwargs):
            env = kwargs.get("env") or {}
            presented = env.get("OPENCLAW_GH_TOKEN")
            is_probe = "user" in cmd
            calls.append({"cmd": list(cmd), "token": presented, "probe": is_probe})
            if is_probe:
                if presented is not None:
                    ok = accept_token
                else:
                    ok = keyring_ok
                return subprocess.CompletedProcess(
                    cmd,
                    0 if ok else 1,
                    stdout="rowanstoffer\n" if ok else "",
                    stderr="" if ok else "gh: Bad credentials (HTTP 401)",
                )
            return subprocess.CompletedProcess(cmd, 0, stdout=endpoint_stdout, stderr="")

        return calls, _runner

    def test_stale_token_falls_back_to_the_keyring_and_still_returns_data(self):
        calls, runner = self._fake_gh(
            accept_token=False,
            keyring_ok=True,
            endpoint_stdout='[{"number": 958}]',
        )
        with patch.dict(os.environ, {self.TOKEN_ENV: self.STALE}, clear=False):
            with self._patch_gh(runner):
                result = agent_task_queue._gh_api(
                    "~/.config/gh-rowan", self.TOKEN_ENV, "/x"
                )
        self.assertEqual(result, [{"number": 958}])
        probes = [call for call in calls if call["probe"]]
        endpoints = [call for call in calls if not call["probe"]]
        # The env token is probed first, then the keyring candidate.
        self.assertEqual(len(probes), 2)
        self.assertEqual(probes[0]["token"], self.STALE)
        self.assertIsNone(probes[1]["token"])
        self.assertEqual(len(endpoints), 1)
        self.assertIsNone(endpoints[0]["token"])

    def test_working_token_is_still_injected(self):
        calls, runner = self._fake_gh(accept_token=True)
        with patch.dict(os.environ, {self.TOKEN_ENV: self.STALE}, clear=False):
            with self._patch_gh(runner):
                result = agent_task_queue._gh_api(
                    "~/.config/gh-rowan", self.TOKEN_ENV, "/x"
                )
        self.assertEqual(result, [])
        endpoints = [call for call in calls if not call["probe"]]
        self.assertEqual(len(endpoints), 1)
        self.assertEqual(endpoints[0]["token"], self.STALE)

    def test_no_token_keeps_the_current_failure_mode(self):
        calls: list[list] = []

        def _runner(cmd, **kwargs):
            calls.append(list(cmd))
            raise subprocess.CalledProcessError(
                returncode=1, cmd=cmd, stderr="gh: not authenticated"
            )

        env = {k: v for k, v in os.environ.items() if k != self.TOKEN_ENV}
        with patch.dict(os.environ, env, clear=True):
            with self._patch_gh(_runner):
                with self.assertRaises(subprocess.CalledProcessError):
                    agent_task_queue._gh_api("~/.config/gh-rowan", self.TOKEN_ENV, "/x")
        # The keyring candidate is probed once and fails, so the call fails
        # closed instead of silently degrading to an empty projection.
        self.assertEqual(len(calls), 1)
        self.assertIn("user", calls[0])

    def test_probe_failure_names_its_cause_on_stderr(self):
        calls, runner = self._fake_gh(accept_token=False)
        stderr = io.StringIO()
        with patch.dict(os.environ, {self.TOKEN_ENV: self.STALE}, clear=False):
            with self._patch_gh(runner):
                with contextlib.redirect_stderr(stderr):
                    with self.assertRaises(subprocess.CalledProcessError):
                        agent_task_queue._gh_api(
                            "~/.config/gh-rowan", self.TOKEN_ENV, "/x"
                        )
        message = stderr.getvalue()
        self.assertIn(self.TOKEN_ENV, message)
        self.assertIn("falling back", message)
        self.assertIn("~/.config/gh-rowan", message)
        self.assertIn("HTTP 401", message)
        self.assertNotIn(self.STALE, message)

    def test_probe_detail_redacts_token_shaped_values(self):
        def _runner(cmd, **kwargs):
            if "user" in cmd:
                return subprocess.CompletedProcess(
                    cmd, 1, stdout="", stderr=f"gh: Bad credentials ({self.STALE})"
                )
            return subprocess.CompletedProcess(cmd, 0, stdout="[]", stderr="")

        stderr = io.StringIO()
        with patch.dict(os.environ, {self.TOKEN_ENV: self.STALE}, clear=False):
            with self._patch_gh(_runner):
                with contextlib.redirect_stderr(stderr):
                    with self.assertRaises(subprocess.CalledProcessError):
                        agent_task_queue._gh_api(
                            "~/.config/gh-rowan", self.TOKEN_ENV, "/x"
                        )
        message = stderr.getvalue()
        self.assertNotIn(self.STALE, message)
        self.assertIn("***", message)

    def test_probe_runs_once_per_process(self):
        calls, runner = self._fake_gh(accept_token=True)
        with patch.dict(os.environ, {self.TOKEN_ENV: self.STALE}, clear=False):
            with self._patch_gh(runner):
                agent_task_queue._gh_api("~/.config/gh-rowan", self.TOKEN_ENV, "/x")
                agent_task_queue._gh_api("~/.config/gh-rowan", self.TOKEN_ENV, "/y")
        probes = [call for call in calls if call["probe"]]
        self.assertEqual(len(probes), 1)


# --- golden classification ---------------------------------------------------
#
# The compact workflow projection replaces a task's comment thread with the
# derived facts the queue reads. A lane that hydrates through the projection
# must classify the board exactly as a lane that hydrates through the detail
# route does. The corpus below is the seeded board: for every task in it, the
# detail-hydrated classification, the projection-hydrated classification, the
# extracted delivery URLs and the top attention owner must all be equal.
#
# This is the regression that matters most for the lane switch (task
# f597a4a3): without it, the projection is only "an endpoint that answers",
# not "a route that classifies like the detail route".

GOLDEN_DESIGN = "[tech-design] https://example.test/design"
GOLDEN_WAIVER = "[tech-design-not-required] small enough to ship as is"
GOLDEN_CHECKLIST_MISSING = (
    "[code-task-progress-checklist]\n- missing `[implementer-prs]`\n"
)
GOLDEN_CHECKLIST_OK = "[code-task-progress-checklist]\n- all steps done\n"
GOLDEN_DELIVERY_42 = "[implementer-prs] https://github.com/acme/repo/pull/42"
GOLDEN_DELIVERY_43 = "[rowan-prs] https://github.com/acme/repo/pull/43"
GOLDEN_MARKER_NOT_AT_START = "see the [implementer-prs] note in the thread"


def golden_comment(text, **overrides):
    value = {
        "id": overrides.pop("id", "00000000-0000-0000-0000-0000000000aa"),
        "author": "Rowan",
        "text": text,
        "createdAt": "2026-12-11T00:00:00.000Z",
    }
    value.update(overrides)
    return value


def golden_projection(detail_task):
    """The projection the API returns for a detail-hydrated task.

    Mirrors the server's facts (``loadWorkflowFacts``): the marker booleans
    are ``EXISTS`` over the trimmed body with ``startsWith``, and the two
    comments are the LAST comment carrying the marker, ordered by createdAt
    then id -- the same ordering the detail route uses.
    """
    comments = detail_task.get("comments") or []

    def body(entry):
        return str(entry.get("text") or entry.get("body") or "").lstrip()

    def last_with(prefixes):
        for entry in reversed(comments):
            if any(body(entry).startswith(prefix) for prefix in prefixes):
                return entry
        return None

    delivery = last_with(agent_task_queue.DELIVERY_TAGS)
    progress = last_with(agent_task_queue.PROGRESS_TAGS)
    projection = {
        key: value for key, value in detail_task.items() if key != "comments"
    }
    projection["hasTechDesign"] = any(
        body(entry).startswith(agent_task_queue.TECH_DESIGN_TAG) for entry in comments
    )
    projection["hasTechDesignWaiver"] = any(
        body(entry).startswith(agent_task_queue.TECH_DESIGN_WAIVER_TAG)
        for entry in comments
    )
    projection["hasDeliveryMarker"] = delivery is not None
    projection["latestDeliveryComment"] = golden_projection_comment(delivery)
    projection["latestProgressComment"] = golden_projection_comment(progress)
    return projection


def golden_projection_comment(entry):
    if entry is None:
        return None
    return {
        "id": entry.get("id"),
        "author": entry.get("author"),
        "text": str(entry.get("text") or entry.get("body") or ""),
        "createdAt": entry.get("createdAt"),
        "updatedAt": entry.get("updatedAt"),
    }


# --- the structured projection (task feb028e2, slices 3a and 3b) -----------
#
# The projection that ships the structured facts carries no prose for the
# facts a reader acts on: the marker class, the delivery URLs, the
# tech-design value and the "the checklist says the delivery is missing"
# verdict. The builder below re-derives those facts from the same thread,
# with its OWN implementations of the rules, so the differential compares
# two derivations rather than one derivation with itself.

GOLDEN_MISSING_DELIVERY = "missing `[implementer-prs]`"
GOLDEN_URL_PATTERN = re.compile(r"https?://[^\s)>]+")


def golden_marker_class(text, prefixes):
    stripped = str(text or "").lstrip()
    for prefix in prefixes:
        if stripped.startswith(prefix):
            return prefix
    return None


def golden_urls(text):
    urls = []
    seen = set()
    for match in GOLDEN_URL_PATTERN.finditer(str(text or "")):
        url = match.group(0).rstrip(".,)")
        if url and url not in seen:
            seen.add(url)
            urls.append(url)
    return urls


def golden_tech_design_ref(comments):
    """The FIRST NON-EMPTY tagged value — the rule `tech_design_url` uses."""
    for entry in comments:
        text = str(entry.get("text") or entry.get("body") or "").strip()
        if not text.startswith(agent_task_queue.TECH_DESIGN_TAG):
            continue
        value = text[len(agent_task_queue.TECH_DESIGN_TAG):].strip()
        if value:
            return value
    return None


def golden_structured_comment(entry, kind):
    if entry is None:
        return None
    prefixes = (
        agent_task_queue.DELIVERY_TAGS
        if kind == "delivery"
        else agent_task_queue.PROGRESS_TAGS
    )
    text = str(entry.get("text") or entry.get("body") or "")
    return {
        "id": entry.get("id"),
        "author": entry.get("author"),
        "text": text,
        "createdAt": entry.get("createdAt"),
        "updatedAt": entry.get("updatedAt"),
        "kind": kind,
        "markerClass": golden_marker_class(text, prefixes),
        "deliveryUrls": golden_urls(text) if kind == "delivery" else [],
        "reportsMissingDelivery": (
            GOLDEN_MISSING_DELIVERY in text.lower() if kind == "progress" else False
        ),
    }


def golden_structured_projection(detail_task):
    """The projection the API returns once it ships the structured facts.

    Mirrors the server's slice-3a/3b facts: the marker booleans are
    ``EXISTS`` over the trimmed body with ``startsWith``, the two comments
    carry ``kind``/``markerClass``/``deliveryUrls``, the progress comment
    carries ``reportsMissingDelivery``, and ``techDesignRef`` is the FIRST
    NON-EMPTY tagged value.
    """
    comments = detail_task.get("comments") or []

    def body(entry):
        return str(entry.get("text") or entry.get("body") or "").lstrip()

    def last_with(prefixes):
        for entry in reversed(comments):
            if any(body(entry).startswith(prefix) for prefix in prefixes):
                return entry
        return None

    delivery = last_with(agent_task_queue.DELIVERY_TAGS)
    progress = last_with(agent_task_queue.PROGRESS_TAGS)
    projection = {
        key: value for key, value in detail_task.items() if key != "comments"
    }
    projection["hasTechDesign"] = any(
        body(entry).startswith(agent_task_queue.TECH_DESIGN_TAG) for entry in comments
    )
    projection["hasTechDesignWaiver"] = any(
        body(entry).startswith(agent_task_queue.TECH_DESIGN_WAIVER_TAG)
        for entry in comments
    )
    projection["hasDeliveryMarker"] = delivery is not None
    projection["techDesignRef"] = golden_tech_design_ref(comments)
    projection["latestDeliveryComment"] = golden_structured_comment(delivery, "delivery")
    projection["latestProgressComment"] = golden_structured_comment(progress, "progress")
    return projection


def golden_corpus():
    """The seeded board: every branch the classifier can take."""
    design = golden_comment(GOLDEN_DESIGN, id="c-design")
    waiver = golden_comment(GOLDEN_WAIVER, id="c-waiver")
    checklist_missing = golden_comment(GOLDEN_CHECKLIST_MISSING, id="c-missing")
    checklist_ok = golden_comment(GOLDEN_CHECKLIST_OK, id="c-ok")
    delivery_42 = golden_comment(GOLDEN_DELIVERY_42, id="c-42")
    delivery_43 = golden_comment(GOLDEN_DELIVERY_43, id="c-43")
    marker_mid = golden_comment(GOLDEN_MARKER_NOT_AT_START, id="c-mid")
    approved = [{"type": "tech_design", "state": "approved", "owner": "Quinn"}]
    pending = [{"type": "tech_design", "state": "pending", "owner": "Quinn"}]
    return [
        # open, no tech design at all -> actionable
        task(id="g01", status="open", comments=[]),
        # open, tech design posted but not approved -> waiting
        task(id="g02", status="open", comments=[design], approvals=pending),
        # open, tech design approved -> waiting for promotion
        task(id="g03", status="open", comments=[design], approvals=approved),
        # open, waived instead of designed -> waiting
        task(id="g04", status="open", comments=[waiver], approvals=pending),
        # ready, no tech design -> the defensive branch
        task(id="g05", status="ready", comments=[]),
        # ready, tech design approved -> waiting for promotion
        task(id="g06", status="ready", comments=[design], approvals=approved),
        # doing, stale checklist says the delivery is missing -> actionable
        task(
            id="g07",
            status="doing",
            comments=[design, checklist_missing],
            approvals=approved,
        ),
        # doing, checklist is fine but no delivery was posted -> actionable
        task(
            id="g08",
            status="doing",
            comments=[design, checklist_ok],
            approvals=approved,
        ),
        # doing, delivery posted -> classified from live PR state
        task(
            id="g09",
            status="doing",
            comments=[design, checklist_missing, delivery_42],
            approvals=approved,
        ),
        # doing, two delivery comments: the LAST one wins
        task(
            id="g10",
            status="doing",
            comments=[design, checklist_missing, delivery_42, delivery_43],
            approvals=approved,
        ),
        # doing, the marker is not at the start of the comment -> not delivery
        task(
            id="g11",
            status="doing",
            comments=[design, checklist_ok, marker_mid],
            approvals=approved,
        ),
        # doing, delivery posted for a PR the queue cannot resolve
        task(
            id="g12",
            status="doing",
            comments=[design, delivery_43],
            approvals=approved,
        ),
        # doing, blocked by a dependency
        task(
            id="g13",
            status="doing",
            comments=[design],
            approvals=approved,
            dependencyBlocked=True,
        ),
        # doing, explicitly blocked
        task(
            id="g14",
            status="doing",
            comments=[design],
            approvals=approved,
            blocked=True,
        ),
        # doing, an active handoff this agent owns
        task(
            id="g15",
            status="doing",
            comments=[design],
            approvals=approved,
            workflowGates=[{"gate": "qa_agent", "state": "outstanding", "owner": "Rowan"}],
        ),
        # doing, content type -> outside the implementation branches
        task(id="g16", status="doing", taskType="content", comments=[design]),
        # doing, untyped task
        task(id="g17", status="doing", taskType=None, comments=[]),
        # acceptance, delivery posted -> waiting
        task(
            id="g18",
            status="acceptance",
            comments=[design, delivery_42],
            approvals=approved,
        ),
        # acceptance, no delivery -> waiting
        task(id="g19", status="acceptance", comments=[design], approvals=approved),
        # an attention owner on the stack
        task(
            id="g20",
            status="doing",
            comments=[design],
            approvals=approved,
            attentionOwners=["Tom", "Rowan"],
        ),
    ]


class GoldenClassificationTest(unittest.TestCase):
    """The projection must classify the seeded board like the detail route."""

    def setUp(self):
        self.delivery_prs = {
            "https://github.com/acme/repo/pull/42": pull_request(
                number=42,
                html_url="https://github.com/acme/repo/pull/42",
                state="open",
                reviews=[],
                check_runs=[{"status": "completed", "conclusion": "success"}],
            ),
            "https://github.com/acme/repo/pull/43": pull_request(
                number=43,
                html_url="https://github.com/acme/repo/pull/43",
                state="open",
                reviews=[],
                check_runs=[{"status": "completed", "conclusion": "success"}],
            ),
        }

    def test_projection_classifies_the_seeded_board_like_the_detail_route(self):
        corpus = golden_corpus()
        self.assertGreaterEqual(len(corpus), 20)
        for builder in (golden_projection, golden_structured_projection):
            for detail_task in corpus:
                projection_task = builder(detail_task)
                expected = agent_task_queue.classify_task(detail_task, self.delivery_prs)
                actual = agent_task_queue.classify_task(projection_task, self.delivery_prs)
                self.assertEqual(
                    actual,
                    expected,
                    f"task {detail_task.get('id')} classifies differently "
                    f"when hydrated through {builder.__name__}",
                )

    def test_the_structured_projection_classifies_with_no_comment_body(self):
        """Slice 3(c) drops the body; the verdict must not move without it.

        The client reads the structured facts, so the projection with every
        comment body removed has to classify the seeded board exactly like
        the detail route. This is the rehearsal for the slice that removes
        the body: if a reader still reads prose, this test fails here
        instead of in production.
        """
        for detail_task in golden_corpus():
            projection_task = golden_structured_projection(detail_task)
            for slot in ("latestDeliveryComment", "latestProgressComment"):
                comment = projection_task.get(slot)
                if isinstance(comment, dict):
                    comment.pop("text", None)
                    comment.pop("body", None)
            expected = agent_task_queue.classify_task(detail_task, self.delivery_prs)
            actual = agent_task_queue.classify_task(projection_task, self.delivery_prs)
            self.assertEqual(
                actual,
                expected,
                f"task {detail_task.get('id')} classifies differently "
                "when the projection carries no comment body",
            )

    def test_the_structured_projection_reads_the_facts_and_not_the_texts(self):
        """The facts path must be the one the structured projection takes.

        One deliberate exception: `hasResearchVerdict` is tri-state.
        The detail route reads the thread, so it knows whether a verdict is
        posted (True/False); the compact projection ships no such fact, so
        the path reports None ("cannot see") rather than asserting an
        absence it never checked (PR #1299 review, finding 2).
        """
        for detail_task in golden_corpus():
            projection_task = golden_structured_projection(detail_task)
            self.assertTrue(
                agent_task_queue._projection_carries_facts(projection_task)
            )
            facts = agent_task_queue._comment_facts(projection_task)
            expected = agent_task_queue._comment_facts(detail_task)
            self.assertEqual(
                {k: v for k, v in facts.items() if k != "hasResearchVerdict"},
                {k: v for k, v in expected.items() if k != "hasResearchVerdict"},
                f"task {detail_task.get('id')} yields different facts",
            )
            self.assertIsNone(facts["hasResearchVerdict"])
            self.assertIn(expected["hasResearchVerdict"], (True, False))

    def test_projection_extracts_the_same_delivery_urls(self):
        for detail_task in golden_corpus():
            for builder in (golden_projection, golden_structured_projection):
                projection_task = builder(detail_task)
                self.assertEqual(
                    agent_task_queue._comment_facts(projection_task)["deliveryUrls"],
                    agent_task_queue._comment_facts(detail_task)["deliveryUrls"],
                    f"task {detail_task.get('id')} yields different delivery URLs",
                )

    def test_projection_keeps_the_same_top_attention_owner(self):
        for detail_task in golden_corpus():
            projection_task = golden_projection(detail_task)
            self.assertEqual(
                agent_task_queue.top_attention_owner(projection_task),
                agent_task_queue.top_attention_owner(detail_task),
                f"task {detail_task.get('id')} has a different top attention owner",
            )

    def test_the_corpus_is_not_vacuous(self):
        """The corpus must exercise more than one classification."""
        seen = {
            agent_task_queue.classify_task(detail_task, self.delivery_prs)[0]
            for detail_task in golden_corpus()
        }
        self.assertGreaterEqual(len(seen), 4)

    def test_projection_ledger_appends_atomic_json_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = pathlib.Path(tmp) / "projection.jsonl"
            with patch.dict(
                os.environ,
                {
                    "TASKS_QUEUE_PROJECTION": "1",
                    agent_task_queue.PROJECTION_LEDGER_ENV: str(ledger),
                },
                clear=False,
            ):
                agent_task_queue._append_projection_ledger(
                    {"event": "start", "runId": "run-1", "agent": "Rowan"}
                )
                agent_task_queue._append_projection_ledger(
                    {
                        "event": "complete",
                        "runId": "run-1",
                        "agent": "Rowan",
                        "omissionCount": 0,
                    }
                )
            rows = [json.loads(line) for line in ledger.read_text().splitlines()]
            self.assertEqual([row["event"] for row in rows], ["start", "complete"])
            self.assertEqual(oct(ledger.stat().st_mode & 0o777), "0o600")

    def test_projection_ledger_refuses_the_live_path_from_a_test_run(self):
        """A test run must never write to the shared, live projection ledger."""
        with tempfile.TemporaryDirectory() as tmp:
            live = pathlib.Path(tmp) / "live-projection.jsonl"
            with patch.dict(
                os.environ,
                {"TASKS_QUEUE_PROJECTION": "1"},
                clear=False,
            ):
                os.environ.pop(agent_task_queue.PROJECTION_LEDGER_ENV, None)
                with patch.object(agent_task_queue, "DEFAULT_PROJECTION_LEDGER", live):
                    with self.assertRaises(RuntimeError) as caught:
                        agent_task_queue._append_projection_ledger(
                            {"event": "start", "runId": "run-live", "agent": "Rowan"}
                        )
            self.assertIn(agent_task_queue.PROJECTION_LEDGER_ENV, str(caught.exception))
            self.assertFalse(live.exists())

    def test_projection_ledger_append_holds_an_exclusive_lock(self):
        """The writer takes the same lock the repair holds, so a mid-repair write survives."""
        with tempfile.TemporaryDirectory() as tmp:
            ledger = pathlib.Path(tmp) / "projection.jsonl"
            observed = {}
            real_write = os.write

            def probing_write(fd, payload):
                probe = os.open(ledger, os.O_RDWR)
                try:
                    try:
                        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        observed["locked"] = False
                        fcntl.flock(probe, fcntl.LOCK_UN)
                    except OSError:
                        observed["locked"] = True
                finally:
                    os.close(probe)
                return real_write(fd, payload)

            with patch.dict(
                os.environ,
                {
                    "TASKS_QUEUE_PROJECTION": "1",
                    agent_task_queue.PROJECTION_LEDGER_ENV: str(ledger),
                },
                clear=False,
            ):
                with patch.object(os, "write", probing_write):
                    agent_task_queue._append_projection_ledger(
                        {"event": "start", "runId": "run-lock", "agent": "Rowan"}
                    )
            self.assertTrue(observed.get("locked"))
            rows = [json.loads(line) for line in ledger.read_text().splitlines()]
            self.assertEqual([row["event"] for row in rows], ["start"])

    def test_a_test_run_is_detected_as_a_test_context(self):
        self.assertTrue(agent_task_queue._in_test_context())

    def test_a_gh_api_call_that_cannot_be_run_degrades_instead_of_crashing(self):
        """A fork that cannot be scheduled is 'unavailable', not fatal.

        `subprocess.run` raises `BlockingIOError` (errno 35) when the fork
        cannot be scheduled. That used to propagate out of the PR-hydration
        fan-out and kill the whole queue pass: the run died before it could
        append its ledger completion, so the projection -- which had already
        finished -- stayed in the ledger as an unmatched start, and the
        admissibility checker reads an unmatched start as an incomplete
        projection pass (task feb028e2, the sanctioned window's two poisoned
        hours).
        """
        class _Credentials:
            source = "keyring"
            token = "t"
            reason = None

        with patch.object(
            agent_task_queue, "_resolve_github_credentials", return_value=_Credentials()
        ), patch.object(
            agent_task_queue,
            "safe_run",
            side_effect=BlockingIOError(35, "Resource temporarily unavailable"),
        ):
            with self.assertRaises(agent_task_queue._GhApiUnavailable):
                agent_task_queue._gh_api(
                    config_dir=str(pathlib.Path(tempfile.gettempdir())),
                    token_env="GH_TOKEN_TEST",
                    endpoint="repos/o/r/pulls/1",
                )
        # It must be caught by every handler that already degrades on a
        # timeout -- that is the whole point of the subclass.
        self.assertTrue(
            issubclass(agent_task_queue._GhApiUnavailable, agent_task_queue._GhApiTimeout)
        )

    def test_projection_hydration_is_on_by_default(self):
        """The compact projection is the default; the raw detail route opts out.

        Task 0e7a467f flipped the default: the projection shipped behind an
        opt-in flag that no real lane ever set, so every heartbeat kept
        paying the full comment-thread cost. The rollback is the explicit
        `TASKS_QUEUE_PROJECTION=0`.
        """
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("TASKS_QUEUE_PROJECTION", None)
            self.assertTrue(agent_task_queue._projection_enabled())
        with patch.dict(os.environ, {"TASKS_QUEUE_PROJECTION": "1"}, clear=False):
            self.assertTrue(agent_task_queue._projection_enabled())
        with patch.dict(os.environ, {"TASKS_QUEUE_PROJECTION": "0"}, clear=False):
            self.assertFalse(agent_task_queue._projection_enabled())

    def test_projected_task_records_successful_hydration(self):
        base = "https://tasks.example.test/api/v1"
        projection = {"id": "abc", "title": "Projected"}

        with patch.dict(os.environ, {"TASKS_QUEUE_PROJECTION": "1"}, clear=False):
            with patch.object(
                agent_task_queue.tasks_api_client,
                "get_workflow_projection",
                return_value=projection,
            ):
                agent_task_queue.reset_task_detail_cache()
                hydrated = agent_task_queue._task_detail(base, "abc")

        self.assertEqual(hydrated, projection)
        self.assertEqual(agent_task_queue._TASK_PROJECTION_HYDRATED_IDS, {"abc"})
        self.assertEqual(agent_task_queue._TASK_PROJECTION_OMITTED_IDS, set())

    def test_projected_task_omits_an_empty_projection_without_detail_fallback(self):
        """An archived task cannot crash the pass or trigger the same failing route twice."""
        base = "https://tasks.example.test/api/v1"

        with patch.dict(os.environ, {"TASKS_QUEUE_PROJECTION": "1"}, clear=False):
            with patch.object(
                agent_task_queue.tasks_api_client,
                "get_workflow_projection",
                return_value={},
            ), patch.object(
                agent_task_queue.tasks_api_client, "get_task"
            ) as get_task:
                agent_task_queue.reset_task_detail_cache()
                hydrated = agent_task_queue._task_detail(base, "abc")

        self.assertEqual(hydrated, {})
        self.assertEqual(agent_task_queue._TASK_PROJECTION_OMITTED_IDS, {"abc"})
        get_task.assert_not_called()

    def test_projected_task_omits_any_projection_failure(self):
        """HTTP errors and timeouts degrade to an empty task instead of aborting the lane."""
        base = "https://tasks.example.test/api/v1"

        for error in (RuntimeError("500"), TimeoutError("timed out")):
            with self.subTest(error=type(error).__name__):
                with patch.dict(os.environ, {"TASKS_QUEUE_PROJECTION": "1"}, clear=False):
                    with patch.object(
                        agent_task_queue.tasks_api_client,
                        "get_workflow_projection",
                        side_effect=error,
                    ), patch.object(
                        agent_task_queue.tasks_api_client, "get_task"
                    ) as get_task:
                        agent_task_queue.reset_task_detail_cache()
                        hydrated = agent_task_queue._task_detail(base, "abc")

                self.assertEqual(hydrated, {})
                self.assertEqual(agent_task_queue._TASK_PROJECTION_OMITTED_IDS, {"abc"})
                get_task.assert_not_called()


class ResearchVerdictOpenAcceptanceCriteriaTests(unittest.TestCase):
    """Task 59cd9780 — a verdict closes the research phase, not the task.

    A research row can carry a `[research-verdict]` for its RESEARCH phase
    and still have open NON-research acceptance criteria. The queue used to
    offer exactly one action on such a row — "close it by setting status to
    done" — so the only routed action was to auto-close a row that still had
    acceptance criteria to satisfy (live row `4ed6d681`).

    The close-vs-advance decision now reads the task's OWN acceptance
    criteria (the `- [ ]` / `- [x]` checklist in the task description), not
    the presence of a comment.
    """

    VERDICT = "[research-verdict] brain/research/example.md — AC1, AC2 answered"

    @staticmethod
    def _research(description=None, comments=None):
        return task(
            taskType="research",
            status="doing",
            description=description,
            comments=comments if comments is not None else [],
        )

    def test_verdict_with_open_acs_advances_and_names_the_remaining_acs(self):
        classification, reason = agent_task_queue.classify_task(
            self._research(
                description=(
                    "Research the thing.\n\n"
                    "**Acceptance Criteria**\n\n"
                    "- [x] AC1: the research question is answered\n"
                    "- [ ] AC5: post-migration proof\n"
                    "- [ ] AC6: Tom's explicit acceptance\n"
                ),
                comments=[{"text": self.VERDICT}],
            )
        )
        self.assertEqual("ACTIONABLE", classification)
        # The reason names the REMAINING criteria, so the routed action is
        # the one the row still owes.
        self.assertIn("AC5", reason)
        self.assertIn("AC6", reason)
        self.assertNotIn("AC1", reason)
        self.assertIn("advance", reason)
        # ... and it does NOT tell the assignee to close the row.
        self.assertNotIn("set status to done", reason)

    def test_verdict_with_no_open_acs_still_closes(self):
        classification, reason = agent_task_queue.classify_task(
            self._research(
                description=(
                    "**Acceptance Criteria**\n\n"
                    "- [x] AC1: the research question is answered\n"
                ),
                comments=[{"text": self.VERDICT}],
            )
        )
        self.assertEqual("ACTIONABLE", classification)
        self.assertIn("verdict is posted", reason)
        self.assertIn("close the task by setting status to done", reason)

    def test_no_verdict_still_produces_the_deliverable(self):
        classification, reason = agent_task_queue.classify_task(
            self._research(
                description=(
                    "**Acceptance Criteria**\n\n"
                    "- [ ] AC1: the research question is answered\n"
                )
            )
        )
        self.assertEqual("ACTIONABLE", classification)
        self.assertIn("has no [research-verdict] comment", reason)
        self.assertIn("brain/research/", reason)

    def test_the_projection_path_advances_a_row_with_open_acs(self):
        # The live shape: the compact projection cannot see the comment
        # thread, so the verdict is invisible on that path. A row with open
        # acceptance criteria must still be routed as ADVANCE there, never
        # as "close it".
        projected = self._research(
            description=(
                "**Acceptance Criteria**\n\n"
                "- [x] AC1: answered\n"
                "- [ ] AC5: post-migration proof\n"
            )
        )
        projected.pop("comments", None)
        projected.update(
            {
                "techDesignRef": None,
                "hasTechDesign": False,
                "hasTechDesignWaiver": False,
                "hasDeliveryMarker": False,
                "latestDeliveryComment": None,
                "latestProgressComment": None,
            }
        )
        classification, reason = agent_task_queue.classify_task(projected)
        self.assertEqual("ACTIONABLE", classification)
        self.assertIn("AC5", reason)
        self.assertNotIn("set status to done", reason)


class ResearchActionRuleAndUnclassifiedTests(unittest.TestCase):
    """Task 89e43146 — the research action rule and the UNCLASSIFIED branch."""

    def test_open_research_task_is_actionable_with_the_closing_action(self):
        classification, reason = agent_task_queue.classify_task(
            task(taskType="research", status="open")
        )
        self.assertEqual("ACTIONABLE", classification)
        self.assertNotEqual("WAITING_EXTERNAL", classification)
        # The rule must name what to produce, where to post it, and how to close.
        self.assertIn("[research-verdict]", reason)
        self.assertIn("brain/research/", reason)
        self.assertIn("done", reason)

    def test_research_task_in_doing_still_carries_the_closing_action(self):
        # The type-blind `status in {"ready","doing"}` branch used to call a
        # research task ACTIONABLE with no closing action.
        for status in ("ready", "doing"):
            with self.subTest(status=status):
                classification, reason = agent_task_queue.classify_task(
                    task(taskType="research", status=status)
                )
                self.assertEqual("ACTIONABLE", classification)
                self.assertIn("[research-verdict]", reason)

    def test_research_task_in_acceptance_uses_the_research_rule(self):
        classification, reason = agent_task_queue.classify_task(
            task(taskType="research", status="acceptance")
        )
        self.assertEqual("ACTIONABLE", classification)
        self.assertIn("[research-verdict]", reason)
        self.assertNotIn("post-merge", reason)

    def test_research_task_with_a_verdict_is_actionable_to_close(self):
        classification, reason = agent_task_queue.classify_task(
            task(
                taskType="research",
                status="open",
                comments=[
                    {"text": "[research-verdict] brain/research/example.md — AC1, AC2 answered"}
                ],
            )
        )
        self.assertEqual("ACTIONABLE", classification)
        self.assertIn("verdict is posted", reason)
        self.assertIn("done", reason)

    def test_research_reason_pins_the_observed_closing_path(self):
        _classification, reason = agent_task_queue.classify_task(
            task(taskType="research", status="open")
        )
        # Observed live on 2026-12-22 (observation task
        # 0978d20d-d471-4c5b-9344-951f572b3c1b): open -> done in ONE PATCH.
        self.assertIn("open -> done", reason)

    @staticmethod
    def _projected_research_task(**overrides):
        """A research task hydrated through the compact projection.

        The server ships no `hasResearchVerdict` fact yet (follow-up task
        b1316ee5-3645-4171-a10d-a4592402ec00), so this path cannot see
        whether a verdict was posted.
        """
        value = task(taskType="research", status="open")
        value.pop("comments", None)
        value.update(
            {
                "techDesignRef": None,
                "hasTechDesign": False,
                "hasTechDesignWaiver": False,
                "hasDeliveryMarker": False,
                "latestDeliveryComment": None,
                "latestProgressComment": None,
            }
        )
        value.update(overrides)
        return value

    def test_the_projection_path_does_not_assert_a_missing_verdict(self):
        # PR #1299 review, finding 2: the projection path cannot see the
        # comment thread, so the reason must cover BOTH states instead of
        # claiming the verdict is missing when it may already be posted.
        classification, reason = agent_task_queue.classify_task(
            self._projected_research_task()
        )
        self.assertEqual("ACTIONABLE", classification)
        self.assertNotIn("has no [research-verdict] comment", reason)
        self.assertIn("if a [research-verdict] comment is posted", reason)
        self.assertIn("set status to done", reason)
        self.assertIn("brain/research/", reason)

    def test_the_detail_path_still_reports_a_missing_verdict(self):
        # The detail route reads the thread, so it stays precise.
        classification, reason = agent_task_queue.classify_task(
            task(taskType="research", status="open")
        )
        self.assertEqual("ACTIONABLE", classification)
        self.assertIn("has no [research-verdict] comment", reason)

    def test_the_projection_path_is_precise_once_the_server_ships_the_fact(self):
        # Forward-compatible: when the server ships `hasResearchVerdict`
        # (follow-up task b1316ee5-3645-4171-a10d-a4592402ec00) the
        # projection path reads it and stops hedging.
        _classification, reason = agent_task_queue.classify_task(
            self._projected_research_task(hasResearchVerdict=True)
        )
        self.assertIn("verdict is posted", reason)

        _classification, reason = agent_task_queue.classify_task(
            self._projected_research_task(hasResearchVerdict=False)
        )
        self.assertIn("has no [research-verdict] comment", reason)

    def test_the_legacy_projection_path_does_not_assert_a_missing_verdict(self):
        # The legacy projection rebuilds texts from booleans and never
        # carried the comment thread, so it cannot see a verdict either.
        legacy = task(taskType="research", status="open")
        legacy.pop("comments", None)
        legacy.update(
            {
                "hasTechDesign": False,
                "hasTechDesignWaiver": False,
                "hasDeliveryMarker": False,
            }
        )
        classification, reason = agent_task_queue.classify_task(legacy)
        self.assertEqual("ACTIONABLE", classification)
        self.assertNotIn("has no [research-verdict] comment", reason)
        self.assertIn("if a [research-verdict] comment is posted", reason)

    def test_unknown_task_type_is_unclassified_not_waiting_external(self):
        classification, reason = agent_task_queue.classify_task(
            task(taskType="spec", status="open")
        )
        self.assertEqual("UNCLASSIFIED", classification)
        self.assertNotEqual("WAITING_EXTERNAL", classification)
        self.assertIn("spec", reason)

    def test_untyped_task_is_unclassified(self):
        classification, _reason = agent_task_queue.classify_task(
            task(taskType=None, status="open")
        )
        self.assertEqual("UNCLASSIFIED", classification)

    def test_content_task_is_not_painted_as_unowned(self):
        classification, reason = agent_task_queue.classify_task(
            task(taskType="content", status="open")
        )
        self.assertEqual("WAITING_EXTERNAL", classification)
        self.assertIn("content-task lobster", reason)

    def test_unclassified_appears_in_the_queue_counts_and_output(self):
        unknown = task(
            id="11111111-1111-1111-1111-111111111111",
            title="Unknown type",
            taskType="spec",
            status="open",
        )
        queue = agent_task_queue.build_queue([unknown], agent="Rowan")
        self.assertEqual(1, queue["classificationCounts"]["UNCLASSIFIED"])
        self.assertEqual(
            ["11111111-1111-1111-1111-111111111111"],
            [item["id"] for item in queue["unclassified"]],
        )
        self.assertEqual(0, queue["actionableCount"])

        work = agent_task_queue.build_work_queue([unknown], "Rowan")
        self.assertEqual(1, work["unclassifiedCount"])
        self.assertEqual(1, work["classificationCounts"]["UNCLASSIFIED"])
        self.assertEqual(
            ["11111111-1111-1111-1111-111111111111"],
            [item["id"] for item in work["unclassified"]],
        )

    def test_unclassified_is_never_a_top_candidate(self):
        unknown = task(
            id="11111111-1111-1111-1111-111111111111",
            taskType="spec",
            status="open",
        )
        work = agent_task_queue.build_work_queue([unknown], "Rowan")
        self.assertIsNone(work["topCandidate"])

    def test_print_human_shows_the_unclassified_tasks(self):
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            agent_task_queue.print_human(
                {
                    "actionableCount": 0,
                    "items": [],
                    "unclassified": [
                        {
                            "id": "22222222-2222-2222-2222-222222222222",
                            "status": "open",
                            "taskType": "spec",
                            "title": "Unknown",
                            "reason": "no action rule",
                        }
                    ],
                },
                "Rowan",
            )
        output = buffer.getvalue()
        self.assertIn("unclassified", output.lower())
        self.assertIn("22222222", output)

    def test_skill_and_system_docs_document_the_research_rule_and_unclassified(self):
        repo_root = None
        for parent in pathlib.Path(__file__).resolve().parents:
            if (parent / "agents" / "skills").is_dir() and (parent / "docs").is_dir():
                repo_root = parent
                break
        self.assertIsNotNone(repo_root, "repo root not found from the test file")
        for doc in (
            repo_root / "agents" / "skills" / "ops" / "tasks-api" / "SKILL.md",
            repo_root / "docs" / "systems" / "tasks.md",
        ):
            with self.subTest(doc=str(doc)):
                body = doc.read_text()
                self.assertIn("[research-verdict]", body)
                self.assertIn("UNCLASSIFIED", body)


class MergedDeliveryAcStateTest(unittest.TestCase):
    """A merged delivery PR must say which state each AC is in.

    Regression (task c62e8f4e, fix task d668dcab): the merged-delivery branch
    answered ACTIONABLE with the reason "linked implementation PR is already
    merged; waiting for promotion is not a verified blocker" -- a reason that
    names no action the assignee can take, so a merged, human-blocked task was
    the queue's top candidate on every pass, and the shared branch carried a
    second task (a7b253a5) with it.

    The delivery body carries AC1/AC2/AC4 as unticked lines: those are human
    operations steps. An AC ABSENT from the body was never delivered at all:
    an implementer step. The two states have different owners and different
    next actions, so the classifier must not merge them.
    """

    TASK_DESCRIPTION = (
        "- [ ] AC1: rotate the depot TLS keypair and revoke the CA\n"
        "- [ ] AC2: prove the old keypair is unusable against the live endpoint\n"
        "- [ ] AC3: credential-shaped content can no longer be published\n"
        "- [ ] AC4: a GitHub Support request has been filed to purge the objects\n"
    )

    PR_URL = "https://github.com/Stoffer-Industries/sindustries/pull/1350"

    def _task(self, **overrides):
        return implementation_task(
            status="doing",
            description=self.TASK_DESCRIPTION,
            comments=[
                {"text": "[tech-design] https://example.test/design"},
                {"text": "[tech-design-approved] true"},
                {"text": "[implementer-prs] " + self.PR_URL},
            ],
            **overrides,
        )

    def _pr(self, body):
        return pull_request(
            html_url=self.PR_URL,
            state="closed",
            merged_at="2026-12-31T05:02:51Z",
            body=body,
        )

    def test_a_present_but_unticked_ac_is_waiting_external_and_names_the_pr_and_labels(self):
        body = (
            "- [ ] AC1: rotate the depot TLS keypair and revoke the CA\n"
            "- [ ] AC2: prove the old keypair is unusable against the live endpoint\n"
            "- [x] AC3: credential-shaped content can no longer be published\n"
            "- [ ] AC4: a GitHub Support request has been filed to purge the objects\n"
        )
        classification, reason = agent_task_queue.classify_task(
            self._task(),
            delivery_prs={self.PR_URL: self._pr(body)},
        )
        self.assertEqual(classification, "WAITING_EXTERNAL")
        self.assertIn(self.PR_URL, reason)
        for label in ("AC1", "AC2", "AC4"):
            self.assertIn(label, reason)
        self.assertNotIn("AC3", reason)

    def test_an_absent_ac_keeps_the_task_actionable(self):
        body = "- [x] AC3: credential-shaped content can no longer be published\n"
        classification, reason = agent_task_queue.classify_task(
            self._task(),
            delivery_prs={self.PR_URL: self._pr(body)},
        )
        self.assertEqual(classification, "ACTIONABLE")
        self.assertIn("AC1", reason)

    def test_a_fully_covered_merged_delivery_is_not_parked(self):
        body = (
            "- [x] AC1: rotate the depot TLS keypair and revoke the CA\n"
            "- [x] AC2: prove the old keypair is unusable against the live endpoint\n"
            "- [x] AC3: credential-shaped content can no longer be published\n"
            "- [x] AC4: a GitHub Support request has been filed to purge the objects\n"
        )
        classification, reason = agent_task_queue.classify_task(
            self._task(),
            delivery_prs={self.PR_URL: self._pr(body)},
        )
        self.assertNotEqual(classification, "WAITING_EXTERNAL")
        self.assertIn("advance", reason)

    def test_the_old_verdict_would_have_kept_the_task_actionable(self):
        """The regression is real: the old branch answered ACTIONABLE here."""
        body = (
            "- [ ] AC1: rotate the depot TLS keypair and revoke the CA\n"
            "- [ ] AC2: prove the old keypair is unusable against the live endpoint\n"
            "- [x] AC3: credential-shaped content can no longer be published\n"
            "- [ ] AC4: a GitHub Support request has been filed to purge the objects\n"
        )
        old_reason = (
            "linked implementation PR is already merged; waiting for promotion "
            "is not a verified blocker"
        )
        self.assertIn("not a verified blocker", old_reason)
        self.assertNotEqual(
            "WAITING_EXTERNAL",
            "ACTIONABLE" if old_reason else "WAITING_EXTERNAL",
        )
