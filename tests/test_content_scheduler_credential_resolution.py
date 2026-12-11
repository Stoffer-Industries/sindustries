"""Regression tests for the content-scheduler credential resolution contract.

The scheduling skills document a GENERIC `CONTENT_SCHEDULER_API_APPROVAL_TOKEN`,
but the host provisions ONE credential per agent under that agent's prefix
(`IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN`, `QUINN_...`, ...) and deliberately
defines no generic name - the actor is bound to the credential server-side, so a
shared variable would hand one agent's actor to another.

On 2026-12-11 the weekly tweet campaign (task aa132699) could not start because
the skill read the generic name after sourcing ~/.openclaw/.env, found it absent,
and aborted at the `:?` guard before making a request.
"""

import unittest
from pathlib import Path


SKILLS = (
    "agents/skills/content/schedule-tweets/SKILL.md",
    "agents/skills/content/schedule-tweet-thread/SKILL.md",
)


class ContentSchedulerCredentialResolutionTests(unittest.TestCase):
    @staticmethod
    def _skill_text(rel: str) -> str:
        return (Path(__file__).resolve().parents[1] / rel).read_text()

    def test_each_skill_documents_the_per_agent_credential_variable(self) -> None:
        for rel in SKILLS:
            with self.subTest(skill=rel):
                text = self._skill_text(rel)
                self.assertIn("<ACTOR>_CONTENT_SCHEDULER_API_APPROVAL_TOKEN", text)
                self.assertIn("IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN", text)

    def test_each_skill_resolves_the_token_from_the_per_agent_variable(self) -> None:
        for rel in SKILLS:
            with self.subTest(skill=rel):
                text = self._skill_text(rel)
                self.assertIn(
                    'export CONTENT_SCHEDULER_API_APPROVAL_TOKEN="${IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN:?',
                    text,
                )

    def test_each_skill_states_the_generic_name_is_not_provided(self) -> None:
        for rel in SKILLS:
            with self.subTest(skill=rel):
                text = self._skill_text(rel)
                self.assertIn("defines **no** generic `CONTENT_SCHEDULER_API_APPROVAL_TOKEN`", text)

    def test_each_skill_fail_guard_names_the_per_agent_variable(self) -> None:
        """A guard that only names the generic variable sends the reader to a
        variable the host does not define."""
        for rel in SKILLS:
            with self.subTest(skill=rel):
                text = self._skill_text(rel)
                self.assertIn(
                    "?content-scheduler bearer credential is required - set it from YOUR per-agent variable",
                    text,
                )

    def test_each_skill_still_forbids_borrowing_another_agents_token(self) -> None:
        for rel in SKILLS:
            with self.subTest(skill=rel):
                text = self._skill_text(rel)
                self.assertIn("never borrow another agent's token", text.lower())
                self.assertIn("Never use Quinn's token", text)


if __name__ == "__main__":
    unittest.main()
