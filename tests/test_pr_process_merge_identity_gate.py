"""Regression tests for the pr-process merge IDENTITY gate.

Task b1d98dc5: PR #1354 (author + assignee `rowanstoffer`) was merged with
`merged actor=quinnstoffer` because the assignee-only gate checked the ROLE
(the PR names you as assignee) but never the ACCOUNT the write ran as. These
tests assert the identity gate is still present and that it REFUSES when the
role precondition passes but the acting account differs from the assignee.
"""

from __future__ import annotations

import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parents[1]
SKILL_PATH = REPO_ROOT / "agents/skills/dev/pr-process/SKILL.md"
GATE_PATH = REPO_ROOT / "agents/skills/dev/pr-process/scripts/assert_merge_identity.py"


def skill_text() -> str:
    return SKILL_PATH.read_text(encoding="utf-8")


def section(text: str, heading: str, next_heading: str) -> str:
    start = text.index(heading)
    end = text.index(next_heading, start + len(heading))
    return text[start:end]


def write_stub_gh(directory: Path, acting: str, assignee: str | None, fail: bool = False) -> Path:
    """Write a stub `gh` that answers the two identity lookups."""
    stub = directory / "gh"
    body = f"""#!/usr/bin/env bash
if [[ "${{FAIL:-0}}" == "1" ]]; then
  echo "stub gh: forced failure" >&2
  exit 1
fi
if [[ "$1" == "api" && "$2" == "user" ]]; then
  printf '%s\\n' '{acting}'
  exit 0
fi
if [[ "$1" == "pr" && "$2" == "view" ]]; then
  printf '%s\\n' '{assignee or ""}'
  exit 0
fi
echo "stub gh: unexpected argv: $*" >&2
exit 9
"""
    stub.write_text(body, encoding="utf-8")
    stub.chmod(stub.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
    return stub


class MergeIdentityGateTests(unittest.TestCase):
    def _run_gate(self, acting: str, assignee: str | None, fail: bool = False):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            write_stub_gh(tmp_path, acting=acting, assignee=assignee, fail=fail)
            env = dict(os.environ)
            env["PATH"] = f"{tmp_path}:{env.get('PATH', '')}"
            env["GH_BIN"] = str(tmp_path / "gh")
            if fail:
                env["FAIL"] = "1"
            proc = subprocess.run(
                [sys.executable, str(GATE_PATH), "1354", "--repo", "Stoffer-Industries/sindustries"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            return proc

    def test_gate_script_exists(self):
        self.assertTrue(GATE_PATH.is_file(), f"missing {GATE_PATH}")

    def test_role_passes_but_acting_account_differs_is_rejected(self):
        """The #1354 case: the PR is assigned to rowanstoffer, the write acts as quinnstoffer."""
        proc = self._run_gate(acting="quinnstoffer", assignee="rowanstoffer")
        self.assertNotEqual(
            proc.returncode,
            0,
            "a differing acting account must be refused even when the role precondition holds",
        )
        self.assertEqual(proc.returncode, 3, proc.stderr)
        self.assertIn("quinnstoffer", proc.stderr)
        self.assertIn("rowanstoffer", proc.stderr)

    def test_matching_acting_account_is_allowed(self):
        proc = self._run_gate(acting="rowanstoffer", assignee="rowanstoffer")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("rowanstoffer", proc.stdout)

    def test_failed_identity_lookup_fails_closed(self):
        proc = self._run_gate(acting="rowanstoffer", assignee="rowanstoffer", fail=True)
        self.assertEqual(proc.returncode, 4, proc.stderr)
        self.assertIn("REFUSED", proc.stderr)

    def test_pr_without_assignee_is_refused(self):
        proc = self._run_gate(acting="rowanstoffer", assignee=None)
        self.assertEqual(proc.returncode, 4, proc.stderr)

    def test_skill_states_the_identity_gate(self):
        text = skill_text()
        merge = section(text, "### Merging after approval", "#### When the merge is refused")
        self.assertIn("Identity gate", merge)
        self.assertIn("acting account", merge)
        self.assertIn("assignee", merge.lower())
        self.assertIn("assert_merge_identity.py", merge)

    def test_skill_states_the_merge_queue_open_merged_at_trap(self):
        text = skill_text()
        merge = section(text, "### Merging after approval", "#### When the merge is refused")
        self.assertIn("An open PR is NOT evidence that nobody queued it", merge)
        self.assertIn("mergeQueueEntry", merge)
        self.assertIn("mergeCommit.oid", merge)


if __name__ == "__main__":
    unittest.main()
