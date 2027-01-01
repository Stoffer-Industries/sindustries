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
import shlex
import stat
import subprocess
import sys
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parents[1]
SKILL_PATH = REPO_ROOT / "agents/skills/dev/pr-process/SKILL.md"
GATE_PATH = REPO_ROOT / "agents/skills/dev/pr-process/scripts/assert_merge_identity.py"
SHIM_PATH = REPO_ROOT / "agents/lib/gh-with-agent-token.sh"
ORCHESTRATION_DOC = REPO_ROOT / "docs/systems/agent-orchestration.md"


def skill_text() -> str:
    return SKILL_PATH.read_text(encoding="utf-8")


def section(text: str, heading: str, next_heading: str) -> str:
    start = text.index(heading)
    end = text.index(next_heading, start + len(heading))
    return text[start:end]


def write_stub_gh(directory: Path, acting: str, assignee: str | None, fail: bool = False) -> Path:
    """Write a stub `gh` that answers the two identity lookups.

    The stub emulates real `gh pr view` field validation: it reads the
    `--json <field>` argument and REJECTS an unknown field exactly the way
    gh does ("Unknown JSON field: <field>", exit 1). The previous stub
    answered any `pr view` invocation with the assignee login regardless of
    the argv, so the gate's `--json assignee` typo (gh exposes `assignees`,
    a list - there is no singular `assignee` field) was invisible to the
    suite and the shipped gate refused EVERY merge with exit 4.
    """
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
  json_field=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--json" ]]; then
      json_field="$arg"
    fi
    prev="$arg"
  done
  json_field="${{GH_JSON_FIELD:-$json_field}}"
  if [[ -n "$json_field" && "$json_field" != "assignees" ]]; then
    echo "Unknown JSON field: $json_field" >&2
    exit 1
  fi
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

    def test_gate_reads_a_real_gh_json_field(self):
        """The gate must ask gh for `assignees`.

        gh exposes `assignees` (a list). `assignee` is not a field, so
        `gh pr view --json assignee` fails with "Unknown JSON field" and
        the shipped gate refused EVERY merge (exit 4) instead of comparing
        accounts. The stub rejects unknown fields like gh does, so a
        regression to the singular field fails this suite.
        """
        proc = self._run_gate(acting="rowanstoffer", assignee="rowanstoffer")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("Unknown JSON field", proc.stderr)

    def test_unknown_json_field_fails_closed(self):
        """A lookup that gh rejects must refuse the merge (exit 4), not pass."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            write_stub_gh(tmp_path, acting="rowanstoffer", assignee="rowanstoffer")
            env = dict(os.environ)
            env["PATH"] = f"{tmp_path}:{env.get('PATH', '')}"
            env["GH_BIN"] = str(tmp_path / "gh")
            env["GH_JSON_FIELD"] = "assignee"
            proc = subprocess.run(
                [sys.executable, str(GATE_PATH), "1354", "--repo", "Stoffer-Industries/sindustries"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(proc.returncode, 4, proc.stderr)
            self.assertIn("REFUSED", proc.stderr)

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


class WriteIdentityGateTests(unittest.TestCase):
    """The shim's write identity gate (task b1d98dc5).

    Two holes were found in review on PR #1357 and are pinned here:

      1. `gh api <path> --input <file>` POSTs with no method flag, so it must
         be classified as a WRITE and identity-gated.
      2. When the agent identity cannot be resolved at all, the gate used to
         be SKIPPED and the write ran under the default profile's account —
         the #1354 failure mode verbatim. It must now fail closed.
    """

    def _classify(self, *args: str) -> int:
        """Return the shim's write/read verdict for a `gh` invocation.

        `__gh_shim_is_write_command` returns 0 for a write and 1 for a read.
        """
        quoted = " ".join(shlex.quote(a) for a in args)
        script = f'source "{SHIM_PATH}"\n__gh_shim_is_write_command {quoted}\n'
        proc = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        return proc.returncode

    def test_gh_api_with_input_is_a_write(self):
        self.assertEqual(
            self._classify("api", "/repos/x/y", "--input", "body.json"),
            0,
            "`gh api --input` POSTs, so it must be identity-gated as a write",
        )

    def test_gh_api_with_input_equals_form_is_a_write(self):
        self.assertEqual(self._classify("api", "/repos/x/y", "--input=body.json"), 0)

    def test_gh_api_with_a_field_is_a_write(self):
        self.assertEqual(self._classify("api", "/repos/x/y", "-f", "title=x"), 0)

    def test_gh_api_with_a_mutation_is_a_write(self):
        self.assertEqual(self._classify("api", "graphql", "-f", "query=mutation{}"), 0)

    def test_gh_api_with_a_non_get_method_is_a_write(self):
        self.assertEqual(self._classify("api", "/repos/x/y", "-X", "POST"), 0)
        self.assertEqual(self._classify("api", "/repos/x/y", "--method", "DELETE"), 0)
        self.assertEqual(self._classify("api", "/repos/x/y", "--method=PATCH"), 0)

    def test_bare_gh_api_is_a_read(self):
        self.assertEqual(self._classify("api", "/repos/x/y"), 1)

    def test_explicit_get_gh_api_is_a_read(self):
        self.assertEqual(self._classify("api", "/repos/x/y", "--method", "GET"), 1)
        self.assertEqual(self._classify("api", "/repos/x/y", "--method=GET"), 1)

    def test_unresolved_agent_write_fails_closed(self):
        """No agent identity -> no expected login -> the write is refused."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            log = tmp_path / "gh.log"
            stub = tmp_path / "gh"
            stub.write_text(
                "#!/usr/bin/env bash\n"
                f'printf \'%s\\n\' "$*" >> "{log}"\n'
                "if [[ \"${1:-}\" == \"api\" && \"${2:-}\" == \"user\" ]]; then\n"
                "  printf '%s\\n' rowanstoffer\n"
                "fi\n"
                "exit 0\n",
                encoding="utf-8",
            )
            stub.chmod(stub.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
            script = (
                f'export PATH="{tmp_path}:$PATH"\n'
                f'export HOME="{tmp_path}"\n'
                "unset GH_SHIM_AGENT OPENCLAW_AGENT_ID CODEX_HOME AGENT_ID\n"
                "unset GITHUB_TOKEN GH_TOKEN GH_CONFIG_DIR\n"
                f'source "{SHIM_PATH}"\n'
                "gh pr create --title x --body y\n"
            )
            proc = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
            self.assertNotEqual(proc.returncode, 0, proc.stdout)
            self.assertIn("agent identity could not be resolved", proc.stderr)
            recorded = log.read_text(encoding="utf-8") if log.exists() else ""
            self.assertNotIn("pr create", recorded, "the write reached gh; it must be refused first")

    def test_system_doc_records_the_default_profile_account_and_input_rule(self):
        text = ORCHESTRATION_DOC.read_text(encoding="utf-8")
        self.assertIn("`--input`", text)
        self.assertIn("quinnstoffer", text)
        self.assertNotIn(
            "resolves to `rowanstoffer`",
            text,
            "the default profile's account is documented wrong (review finding 3)",
        )


if __name__ == "__main__":
    unittest.main()
