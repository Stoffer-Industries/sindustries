"""CI entry point for the gh-with-agent-token.sh regression harness.

Task b1d98dc5: the write identity gate lives in the bash shim, but the bash
harness was never wired into CI — `python -m unittest discover -s agents/lib`
only collects python modules, so a regression in the shim could land unnoticed.
This module runs the bash harness from the CI job that already collects
`agents/lib`, so the shim's behaviour (including the new fail-closed write
gate) is covered on every push.

The harness itself is the source of truth for the cases; this wrapper only
executes it and turns a failure into a test failure.
"""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import unittest


LIB_DIR = Path(__file__).resolve().parent
HARNESS = LIB_DIR / "tests" / "test_gh_with_agent_token.sh"


class GhWithAgentTokenHarnessTests(unittest.TestCase):
    def test_harness_exists(self):
        self.assertTrue(HARNESS.is_file(), f"missing {HARNESS}")

    def test_harness_passes(self):
        bash = shutil.which("bash")
        if bash is None:  # pragma: no cover - bash is present on macOS and CI
            self.skipTest("bash is not available")
        env = dict(os.environ)
        # No GIT_DIR override: in a linked worktree `.git` is a file, and
        # pointing GIT_DIR at it breaks the harness's own repo-root lookup.
        proc = subprocess.run(
            [bash, str(HARNESS)],
            capture_output=True,
            text=True,
            cwd=str(LIB_DIR.parent.parent),
            env=env,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"gh-with-agent-token.sh harness failed:\n{proc.stdout}\n{proc.stderr}",
        )


if __name__ == "__main__":
    unittest.main()
