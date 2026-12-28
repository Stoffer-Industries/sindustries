"""Regression tests for the pr-process merge role gate.

Task 61854652: on 2026-12-28 a reviewer (Quinn) merged a PR it had only
reviewed, because the "Merging after approval" branch in
`agents/skills/dev/pr-process/SKILL.md` was written as a self-contained
precondition checklist with no role precondition at all. These tests assert the
role gate is still present, so the rule cannot be silently removed again.
"""

from __future__ import annotations

from pathlib import Path
import unittest


REPO_ROOT = Path(__file__).resolve().parents[1]
SKILL_PATH = REPO_ROOT / "agents/skills/dev/pr-process/SKILL.md"


def skill_text() -> str:
    return SKILL_PATH.read_text(encoding="utf-8")


def section(text: str, heading: str, next_heading: str) -> str:
    """Return the body of `heading` up to the next heading of the same level."""
    start = text.index(heading)
    end = text.index(next_heading, start + len(heading))
    return text[start:end]


class MergeRoleGateTests(unittest.TestCase):
    def test_skill_file_exists(self):
        self.assertTrue(SKILL_PATH.is_file(), f"missing {SKILL_PATH}")

    def test_reviewer_section_forbids_gh_pr_merge_next_to_the_review_command(self):
        text = skill_text()
        reviewer = section(text, "## If you are the reviewer", "## If you are the assignee")

        self.assertIn("`gh pr review`", reviewer)
        self.assertIn(
            "Never run `gh pr merge`",
            reviewer,
            "the reviewer section must carry an explicit prohibition on `gh pr merge`",
        )
        # The prohibition must name the queue enqueue too: `--auto` enqueues the
        # PR, so a prohibition that only covers the local merge is not enough.
        self.assertIn("enqueue", reviewer)
        self.assertIn("assignee merges", reviewer)

    def test_merge_branch_states_the_role_gate_before_any_merge_example(self):
        text = skill_text()
        merge = section(text, "### Merging after approval", "#### When the merge is refused")

        gate_at = merge.index("Role gate")
        first_command_at = merge.index("gh pr merge")

        self.assertLess(
            gate_at,
            first_command_at,
            "the role gate must be stated before the first `gh pr merge` example",
        )
        self.assertIn("applies ONLY when the acting agent is the PR's **assignee**", merge)
        self.assertIn("reviewer", merge.lower())

    def test_merge_preconditions_read_as_the_pr_state_not_as_permission(self):
        text = skill_text()
        merge = section(text, "### Merging after approval", "#### When the merge is refused")

        self.assertIn(
            "not who is allowed to merge it",
            merge,
            "the preconditions must read as the PR's state, not as evidence the caller may merge",
        )
        self.assertIn("**you are the assignee**", merge)

    def test_open_pr_is_not_evidence_that_nobody_queued_it(self):
        text = skill_text()
        merge = section(text, "### Merging after approval", "#### When the merge is refused")

        self.assertIn("An open PR is NOT evidence that nobody queued it", merge)
        self.assertIn("mergeQueueEntry", merge)
        self.assertIn("mergeCommit.oid", merge)


if __name__ == "__main__":
    unittest.main()
