"""Contract test for the AC5 final-read harness (scripts/ac5-final-read.*).

Task 54fc4550. The harness used to be structurally unable to post: the
canonical marker lived in TWO places (the shell and the body generator) and
the generator -- the component that writes the body -- never emitted it at
all. The shell's body self-check therefore could never pass and every
deadline run exited 9 ("post NOTHING"), even when the underlying read was
valid.

These tests pin the five acceptance criteria of that task as executable
contracts, so a future divergence fails CI instead of failing at a deadline:

  AC1  the marker has ONE definition, in the writer, and the reader takes it
       from there; a grep over the harness finds the literal in the writer only
  AC2  the generated body carries the marker and a harness run exits 0 with its
       self-check passing (not 9)
  AC3  the generator emits the marker AND the harness's marker equals the
       generator's marker
  AC4  the failure modes are enumerated in one place, the exit codes are the
       documented ones, and the self-check stays fail-closed
  AC5  the hand-post fallback is covered by the SAME self-check, so evidence
       cannot reach the task without passing the guard

Run:  python -m unittest discover -s tests -p 'test_*.py'
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = REPO_ROOT / "scripts"
DIFF_PATH = SCRIPTS_DIR / "ac5-final-read-diff.py"
SHELL_PATH = SCRIPTS_DIR / "ac5-final-read.sh"
PROTOCOL_PATH = SCRIPTS_DIR / "ac5-final-read-protocol.json"


def _load_diff_module():
    spec = importlib.util.spec_from_file_location("ac5_final_read_diff", DIFF_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


diff = _load_diff_module()


def run(cmd, **kwargs):
    return subprocess.run(cmd, capture_output=True, text=True, **kwargs)


class HarnessLayoutTests(unittest.TestCase):
    """The promoted harness exists in its durable home."""

    def test_all_three_harness_files_exist(self):
        for path in (DIFF_PATH, SHELL_PATH, PROTOCOL_PATH):
            with self.subTest(path=path.name):
                self.assertTrue(path.is_file(), f"missing {path}")

    def test_protocol_file_pins_every_protocol_constant(self):
        data = json.loads(PROTOCOL_PATH.read_text())
        for key in diff.PROTOCOL_FIELDS:
            with self.subTest(key=key):
                self.assertTrue(data.get(key), f"protocol file does not pin {key}")

    def test_protocol_file_is_valid_json(self):
        json.loads(PROTOCOL_PATH.read_text())


class MarkerSingleSourceTests(unittest.TestCase):
    """AC1 + AC3 -- one definition of the marker, in the writer."""

    def test_marker_literal_appears_only_in_the_writer(self):
        marker = diff.CANONICAL_MARKER
        self.assertIn(marker, DIFF_PATH.read_text())
        for path in (SHELL_PATH, PROTOCOL_PATH):
            with self.subTest(path=path.name):
                self.assertNotIn(
                    marker,
                    path.read_text(),
                    f"the canonical marker literal must live in the writer only, not in {path.name}",
                )

    def test_marker_literal_appears_exactly_once_in_the_writer(self):
        marker = diff.CANONICAL_MARKER
        self.assertEqual(
            DIFF_PATH.read_text().count(marker),
            1,
            "the marker must be DEFINED once in the writer; a second literal copy is the "
            "divergence this harness was hardened against",
        )

    def test_harness_reads_the_marker_from_the_generator(self):
        shell = SHELL_PATH.read_text()
        self.assertIn("--print-marker", shell)
        self.assertRegex(shell, r'CANONICAL_MARKER=\$\(python3\s+"\$DIFF"\s+--print-marker\)')

    def test_print_marker_agrees_with_the_module_constant(self):
        proc = run([sys.executable, str(DIFF_PATH), "--print-marker"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), diff.CANONICAL_MARKER)

    def test_generator_emits_the_marker_into_the_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            body = Path(tmp) / "body.txt"
            proc = run(
                [
                    sys.executable,
                    str(DIFF_PATH),
                    _fixture_csv(tmp, "a.csv"),
                    _fixture_csv(tmp, "b.csv"),
                    "--protocol",
                    str(PROTOCOL_PATH),
                    "--body-out",
                    str(body),
                ]
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn(diff.CANONICAL_MARKER, body.read_text())


class SelfCheckTests(unittest.TestCase):
    """AC2 + AC4 -- the self-check passes on a good body and fails closed."""

    def test_self_check_passes_on_a_body_carrying_the_marker(self):
        ok, reason = diff.self_check(f"body\n{diff.CANONICAL_MARKER}\n", dry_validation=False)
        self.assertTrue(ok, reason)

    def test_self_check_fails_closed_on_a_body_without_the_marker(self):
        ok, reason = diff.self_check("body without the marker\n", dry_validation=False)
        self.assertFalse(ok)
        self.assertIn("canonical marker", reason)

    def test_self_check_fails_closed_on_an_empty_body(self):
        ok, _ = diff.self_check("   \n", dry_validation=False)
        self.assertFalse(ok)

    def test_dry_run_body_must_carry_the_dry_validation_stamp(self):
        ok, _ = diff.self_check(f"{diff.CANONICAL_MARKER}\n", dry_validation=True)
        self.assertFalse(ok)

    def test_closed_window_body_must_not_carry_the_dry_validation_stamp(self):
        ok, _ = diff.self_check(
            f"{diff.CANONICAL_MARKER}\nDRY VALIDATION - NOT THE AC5 READ\n",
            dry_validation=False,
        )
        self.assertFalse(ok)

    def test_self_check_cli_exits_zero_on_a_good_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            body = Path(tmp) / "body.txt"
            body.write_text(f"body\n{diff.CANONICAL_MARKER}\n")
            proc = run([sys.executable, str(DIFF_PATH), "--self-check", str(body)])
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_self_check_cli_exits_nine_on_a_bad_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            body = Path(tmp) / "body.txt"
            body.write_text("no marker here\n")
            proc = run([sys.executable, str(DIFF_PATH), "--self-check", str(body)])
            self.assertEqual(proc.returncode, 9, proc.stdout + proc.stderr)
            self.assertIn("Post NOTHING", proc.stdout)


class HarnessRunTests(unittest.TestCase):
    """AC2 -- a harness run exits 0 with its self-check passing (not 9)."""

    def test_self_test_mode_exits_zero_and_carries_the_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            workdir = Path(tmp)
            env = dict(os.environ)
            env["AC5_WORKDIR"] = str(workdir)
            env["AC5_A_CSV"] = _fixture_csv(tmp, "a.csv")
            env["AC5_B_CSV"] = _fixture_csv(tmp, "b.csv")
            env.pop("ALLOW_EARLY", None)
            proc = run(["bash", str(SHELL_PATH), "self-test"], env=env)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            body = workdir / "ac5-final-body.txt"
            self.assertTrue(body.is_file())
            self.assertIn(diff.CANONICAL_MARKER, body.read_text())

    def test_self_test_mode_does_not_reimplement_the_marker_check_in_the_shell(self):
        shell = SHELL_PATH.read_text()
        self.assertNotIn(
            "grep -q",
            shell,
            "the body check must be the one implementation in the writer, not a grep in the shell",
        )


class DryRehearsalTests(unittest.TestCase):
    """The dry rehearsal path must WORK: stamp the body BEFORE the check.

    The harness stamped the body AFTER the self-check had run, so a dry run
    always exited 9 ("post NOTHING") on a perfectly valid read -- the exact
    failure signature this harness exists to kill, surviving in the dry path.
    """

    def _self_test(self, tmp: str, allow_early: bool):
        workdir = Path(tmp)
        env = dict(os.environ)
        env["AC5_WORKDIR"] = str(workdir)
        env["AC5_A_CSV"] = _fixture_csv(tmp, "a.csv")
        env["AC5_B_CSV"] = _fixture_csv(tmp, "b.csv")
        if allow_early:
            env["ALLOW_EARLY"] = "1"
        else:
            env.pop("ALLOW_EARLY", None)
        proc = run(["bash", str(SHELL_PATH), "self-test"], env=env)
        return proc, workdir / "ac5-final-body.txt"

    def test_dry_self_test_exits_zero_and_produces_a_stamped_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc, body = self._self_test(tmp, allow_early=True)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue(body.is_file())
            self.assertIn(diff.DRY_VALIDATION_STAMP, body.read_text())

    def test_a_real_self_test_body_carries_no_dry_stamp(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc, body = self._self_test(tmp, allow_early=False)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertNotIn(diff.DRY_VALIDATION_STAMP, body.read_text())

    def test_the_writer_stamps_a_dry_body_and_only_a_dry_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            dry = Path(tmp) / "dry.txt"
            proc = run(
                [
                    sys.executable,
                    str(DIFF_PATH),
                    _fixture_csv(tmp, "a.csv"),
                    _fixture_csv(tmp, "b.csv"),
                    "--protocol",
                    str(PROTOCOL_PATH),
                    "--body-out",
                    str(dry),
                    "--dry-validation",
                ]
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn(diff.DRY_VALIDATION_STAMP, dry.read_text())
            self.assertIn(diff.CANONICAL_MARKER, dry.read_text())

            real = Path(tmp) / "real.txt"
            proc = run(
                [
                    sys.executable,
                    str(DIFF_PATH),
                    _fixture_csv(tmp, "a.csv"),
                    _fixture_csv(tmp, "b.csv"),
                    "--protocol",
                    str(PROTOCOL_PATH),
                    "--body-out",
                    str(real),
                ]
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertNotIn(diff.DRY_VALIDATION_STAMP, real.read_text())

    def test_post_mode_refuses_a_dry_run_body(self):
        """A rehearsal body must never reach the task -- post NOTHING."""
        with tempfile.TemporaryDirectory() as tmp:
            workdir = Path(tmp)
            body = workdir / "ac5-final-body.txt"
            proc = run(
                [
                    sys.executable,
                    str(DIFF_PATH),
                    _fixture_csv(tmp, "a.csv"),
                    _fixture_csv(tmp, "b.csv"),
                    "--protocol",
                    str(PROTOCOL_PATH),
                    "--body-out",
                    str(body),
                    "--dry-validation",
                ]
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            env = dict(os.environ)
            env["AC5_WORKDIR"] = str(workdir)
            env.pop("ALLOW_EARLY", None)
            proc = run(["bash", str(SHELL_PATH), "post"], env=env)
            self.assertEqual(proc.returncode, 9, proc.stdout + proc.stderr)
            self.assertIn("Post NOTHING", proc.stdout + proc.stderr)


class ExitCodeTests(unittest.TestCase):
    """AC4 -- one enumeration, the documented codes, no strays."""

    DOCUMENTED = {0, 3, 4, 5, 6, 7, 8, 9}

    def test_canonical_table_is_the_documented_one(self):
        self.assertEqual(set(diff.EXIT_CODES), self.DOCUMENTED)

    def test_exit_code_table_is_printed_by_the_module(self):
        proc = run([sys.executable, str(DIFF_PATH), "--exit-codes"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for code in self.DOCUMENTED:
            with self.subTest(code=code):
                self.assertRegex(proc.stdout, rf"(?m)^{code}\s+\S")

    def test_shell_uses_only_documented_exit_codes(self):
        shell = SHELL_PATH.read_text()
        used = _shell_exit_codes(shell)
        self.assertTrue(used.issubset(self.DOCUMENTED), f"undocumented exit codes used: {used - self.DOCUMENTED}")

    def test_shell_can_reach_every_documented_failure_code(self):
        shell = SHELL_PATH.read_text()
        used = _shell_exit_codes(shell)
        # 0 is the success path; every failure mode must be reachable.
        self.assertEqual(used, self.DOCUMENTED, f"failure modes not reachable from the shell: {self.DOCUMENTED - used}")

    def test_shell_does_not_carry_a_second_enumeration(self):
        """The failure modes are enumerated in ONE place (the writer)."""
        shell = SHELL_PATH.read_text()
        table_rows = re.findall(r"(?m)^\s{2,}[0-9]+[.):]\s+\S", shell)
        self.assertEqual(
            table_rows,
            [],
            "the shell must not restate the exit-code table; it points at "
            "ac5-final-read-diff.py --exit-codes instead",
        )
        self.assertIn("--exit-codes", shell)


class HandPostCoverageTests(unittest.TestCase):
    """AC5 -- the hand-post path is covered by the SAME self-check."""

    def test_shell_has_a_post_mode(self):
        shell = SHELL_PATH.read_text()
        self.assertIn("MODE: post", shell)

    def test_post_mode_runs_the_self_check_before_it_writes(self):
        shell = SHELL_PATH.read_text()
        start = shell.index("MODE: post")
        end = shell.index("MODE: run", start)
        post_block = shell[start:end]
        check_at = post_block.index("body_self_check")
        write_at = post_block.index("curl")
        self.assertLess(
            check_at,
            write_at,
            "the post mode must run the body self-check BEFORE it posts anything",
        )

    def test_post_mode_fails_closed_when_the_self_check_fails(self):
        shell = SHELL_PATH.read_text()
        start = shell.index("MODE: post")
        end = shell.index("MODE: run", start)
        post_block = shell[start:end]
        self.assertIn(
            "die 9",
            post_block,
            "a failed self-check in the post mode must abort before the write",
        )

    def test_the_post_mode_uses_the_writers_self_check(self):
        shell = SHELL_PATH.read_text()
        start = shell.index("MODE: post")
        end = shell.index("MODE: run", start)
        self.assertIn("body_self_check", shell[start:end])
        # and the helper itself delegates to the writer's implementation
        helper_start = shell.index("body_self_check() {")
        helper_end = shell.index("}", helper_start)
        helper = shell[helper_start:helper_end]
        self.assertIn("--self-check", helper)
        self.assertNotIn("grep -q", helper)


def _shell_exit_codes(shell: str) -> set[int]:
    """Every exit code the shell can actually produce (`exit N` and `die N`)."""
    used = {int(m) for m in re.findall(r"\bexit\s+(\d+)\b", shell)}
    used |= {int(m) for m in re.findall(r"\bdie\s+(\d+)\b", shell)}
    return used


def _fixture_csv(tmp: str, name: str) -> str:
    """Write a minimal two-metric snapshot CSV and return its path."""
    path = Path(tmp) / name
    path.write_text(
        "metric,calls,rows,statements,first_seen,entries_first_seen_after_deploy,"
        "calls_baseline,rows_baseline,statements_baseline\n"
        "oldpath_group,100,200,1,2026-12-22 12:53:15.511737+00,0,100,200,1\n"
        "newpath_gate,7,9,1,2026-12-22 13:00:00.000000+00,0,0,0,0\n"
    )
    return str(path)


if __name__ == "__main__":
    unittest.main()
