"""Regression tests for the content-scheduler credential resolution contract.

The scheduling skills document a GENERIC `CONTENT_SCHEDULER_API_APPROVAL_TOKEN`,
but the host provisions ONE credential per agent under that agent's prefix
(`IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN`, `QUINN_...`, ...) and deliberately
defines no generic name - the actor is bound to the credential server-side, so a
shared variable would hand one agent's actor to another.

On 2026-12-11 the weekly tweet campaign (task aa132699) could not start because
the skill read the generic name after sourcing ~/.openclaw/.env, found it absent,
and aborted at the `:?` guard before making a request.

The first fix hard-coded `IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN` into the
resolution block of BOTH skills. Both skills are shared ("Any agent can use
this"), so a Quinn/Rowan/Ash/Lox caller following that block either failed while
holding its own provisioned credential, or - because `~/.openclaw/.env` carries
EVERY agent's prefixed credential - silently authenticated AS IVY. Review
ivystoffer (2026-12-13) called it "one blocking cross-agent correctness issue",
and noted the regression test cemented the bug.

Credential selection is therefore ACTOR-AWARE: the caller declares its own
prefix, the block maps that prefix to exactly ONE variable, and there is no
fallback branch - a missing per-agent variable FAILS rather than resolving to
another agent's credential. The tests below EXECUTE the documented block, so
the no-borrowing property is measured rather than asserted in prose.
"""

import os
import re
import subprocess
import unittest
from pathlib import Path


SKILLS = (
    "agents/skills/content/schedule-tweets/SKILL.md",
    "agents/skills/content/schedule-tweet-thread/SKILL.md",
)

# Every agent that owns a content-scheduler credential. The resolution block
# must map each prefix to that agent's OWN variable and to nothing else.
ACTORS = ("IVY", "QUINN", "ROWAN", "ASH", "LOX")

BASH_BLOCK = re.compile(r"```bash\n(.*?)```", re.DOTALL)


def _resolution_block(text: str) -> str:
    """The bash block that resolves the credential for the calling agent."""
    for block in BASH_BLOCK.findall(text):
        if "CONTENT_SCHEDULER_ACTOR_PREFIX" in block:
            return block
    raise AssertionError("no actor-aware credential-resolution block found")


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

    def test_each_skill_resolves_the_token_from_the_calling_actors_prefix(self) -> None:
        """Selection is actor-aware: the block maps the CALLER'S declared
        prefix, and it must not hard-code one agent's variable into the export.
        """
        for rel in SKILLS:
            with self.subTest(skill=rel):
                block = _resolution_block(self._skill_text(rel))
                self.assertIn("CONTENT_SCHEDULER_ACTOR_PREFIX", block)
                # Ivy AND at least one non-Ivy actor are both mapped.
                self.assertIn("IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN", block)
                self.assertIn("QUINN_CONTENT_SCHEDULER_API_APPROVAL_TOKEN", block)
                # The regression this test exists to catch: one agent's
                # variable baked into the export for every caller.
                self.assertNotIn(
                    'export CONTENT_SCHEDULER_API_APPROVAL_TOKEN="${IVY_',
                    block,
                )

    def test_each_skill_maps_every_actor_prefix_to_its_own_variable(self) -> None:
        """No actor may resolve to another actor's credential."""
        for rel in SKILLS:
            with self.subTest(skill=rel):
                block = _resolution_block(self._skill_text(rel))
                for actor in ACTORS:
                    with self.subTest(actor=actor):
                        self.assertRegex(
                            block,
                            rf"\b{actor}\)\s+CONTENT_SCHEDULER_API_APPROVAL_TOKEN="
                            rf'"\${{{actor}_CONTENT_SCHEDULER_API_APPROVAL_TOKEN}}"',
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


class ContentSchedulerCredentialResolutionBehaviourTests(unittest.TestCase):
    """Executes the documented block. The no-borrowing property is measured,
    not asserted: a caller that declares the wrong prefix, or has no credential
    of its own, must FAIL rather than inherit another agent's token."""

    @staticmethod
    def _skill_text(rel: str) -> str:
        return (Path(__file__).resolve().parents[1] / rel).read_text()

    @staticmethod
    def _run(rel: str, env: dict) -> subprocess.CompletedProcess:
        block = _resolution_block(ContentSchedulerCredentialResolutionBehaviourTests._skill_text(rel))
        script = block + '\nprintf %s "$CONTENT_SCHEDULER_API_APPROVAL_TOKEN"\n'
        return subprocess.run(
            ["bash", "-c", script],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )

    @staticmethod
    def _base_env(**extra: str) -> dict:
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
        env.update(extra)
        return env

    def test_ivy_resolves_ivys_own_credential(self) -> None:
        for rel in SKILLS:
            with self.subTest(skill=rel):
                proc = self._run(
                    rel,
                    self._base_env(
                        CONTENT_SCHEDULER_ACTOR_PREFIX="IVY",
                        IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN="ivy-sentinel",
                    ),
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual(proc.stdout.strip(), "ivy-sentinel")

    def test_a_non_ivy_actor_resolves_its_own_credential(self) -> None:
        """Quinn is not Ivy. With BOTH credentials present, the caller's own
        prefix decides which one is used."""
        for rel in SKILLS:
            with self.subTest(skill=rel):
                proc = self._run(
                    rel,
                    self._base_env(
                        CONTENT_SCHEDULER_ACTOR_PREFIX="QUINN",
                        IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN="ivy-sentinel",
                        QUINN_CONTENT_SCHEDULER_API_APPROVAL_TOKEN="quinn-sentinel",
                    ),
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual(proc.stdout.strip(), "quinn-sentinel")

    def test_missing_own_credential_fails_instead_of_borrowing_another_agents(self) -> None:
        """The caller's own variable is absent while ANOTHER agent's is present.
        The block must FAIL, and must not export the other agent's credential."""
        for rel in SKILLS:
            with self.subTest(skill=rel):
                proc = self._run(
                    rel,
                    self._base_env(
                        CONTENT_SCHEDULER_ACTOR_PREFIX="QUINN",
                        IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN="ivy-sentinel",
                    ),
                )
                self.assertNotEqual(proc.returncode, 0)
                self.assertNotIn("ivy-sentinel", proc.stdout)
                self.assertNotIn("ivy-sentinel", proc.stderr)

    def test_resolution_fails_when_the_caller_declares_no_prefix(self) -> None:
        """With no declared prefix there is no actor to bind, so the block must
        not guess one - least of all Ivy."""
        for rel in SKILLS:
            with self.subTest(skill=rel):
                proc = self._run(
                    rel,
                    self._base_env(
                        IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN="ivy-sentinel",
                    ),
                )
                self.assertNotEqual(proc.returncode, 0)
                self.assertNotIn("ivy-sentinel", proc.stdout)
                self.assertNotIn("ivy-sentinel", proc.stderr)

    def test_resolution_fails_on_an_unknown_prefix(self) -> None:
        for rel in SKILLS:
            with self.subTest(skill=rel):
                proc = self._run(
                    rel,
                    self._base_env(
                        CONTENT_SCHEDULER_ACTOR_PREFIX="NOTANAGENT",
                        IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN="ivy-sentinel",
                    ),
                )
                self.assertNotEqual(proc.returncode, 0)
                self.assertNotIn("ivy-sentinel", proc.stdout)


class ContentSchedulerSkillBlocksParseTests(unittest.TestCase):
    """A documented command that cannot PARSE is worse than a missing one: the
    agent following it gets a syntax error instead of the actionable guard.

    The credential-resolution block originally shipped an apostrophe inside
    ${VAR:?message}. Bash parses the `:?` word as a nested quoting context, so
    the apostrophe opens a single quote it never closes and the WHOLE block
    fails `bash -n`. The text-only test never noticed: CI was green while the
    documented command could never run."""

    @staticmethod
    def _skill_text(rel: str) -> str:
        return (Path(__file__).resolve().parents[1] / rel).read_text()

    def test_every_documented_bash_block_parses(self) -> None:
        for rel in SKILLS:
            with self.subTest(skill=rel):
                text = self._skill_text(rel)
                blocks = BASH_BLOCK.findall(text)
                self.assertTrue(blocks, f"no bash blocks found in {rel}")
                for index, block in enumerate(blocks):
                    with self.subTest(block=index):
                        proc = subprocess.run(
                            ["bash", "-n"],
                            input=block,
                            capture_output=True,
                            text=True,
                            timeout=30,
                        )
                        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_no_parameter_expansion_word_contains_an_apostrophe(self) -> None:
        """`${VAR:?message}` parses its word as a nested quoting context, so an
        apostrophe in the message opens a single quote bash never closes."""
        for rel in SKILLS:
            with self.subTest(skill=rel):
                text = self._skill_text(rel)
                for expansion in re.findall(r"\$\{[^}]*[:?][^}]*\}", text):
                    with self.subTest(expansion=expansion[:70]):
                        self.assertNotIn("'", expansion)


if __name__ == "__main__":
    unittest.main()
