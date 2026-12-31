"""Regression tests for the prebuilt ``feature-task`` binary's freshness check.

The mint path for a ``qa_agent`` approval prefers a prebuilt release binary
over ``cargo run --release``, because the mint is the approval WRITE path and
should not pay a compile. That preference is only safe while the binary is
NEWER than the source it was built from — and nothing in the fleet refreshes
the release profile, so the binary ages indefinitely (``target/`` is
gitignored and survives the Edge webhook's rewrite of the canonical checkout).

On 2026-12-23 the prebuilt binary was five days old and predated the crate's
counted-set rule, so the QA attestation path could attest against stale
logic — silently, because a stale binary still returns a structurally valid
attestation.

These tests pin the contract: a stale binary is never used, and a stale
binary degrades to a rebuild rather than to a wrong verdict.
"""

import contextlib
import importlib.util
import io
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch


MODULE_PATH = pathlib.Path(__file__).parents[1] / "tasks_api_client.py"
SPEC = importlib.util.spec_from_file_location("tasks_api_client", MODULE_PATH)
tasks_api_client = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(tasks_api_client)


def _write(path: pathlib.Path, mtime: float) -> None:
    """Write a file with an explicit mtime so the comparison is deterministic."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("placeholder", encoding="utf-8")
    os.utime(path, (mtime, mtime))


class FeatureTaskBinaryFreshnessTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.crate = pathlib.Path(self._tmp.name) / "feature-task"
        (self.crate / "src").mkdir(parents=True)
        (self.crate / "target" / "release").mkdir(parents=True)
        self.manifest = self.crate / "Cargo.toml"
        self.binary = self.crate / "target" / "release" / "feature-task"
        _write(self.manifest, 1000.0)
        _write(self.crate / "src" / "lib.rs", 1000.0)
        _write(self.binary, 2000.0)

    def _patched_manifest(self):
        return patch.object(
            tasks_api_client, "feature_task_manifest", return_value=self.manifest
        )

    def test_returns_the_binary_when_it_is_newer_than_every_source(self) -> None:
        with self._patched_manifest():
            self.assertEqual(tasks_api_client.feature_task_binary(), self.binary)

    def test_returns_none_when_the_binary_is_missing(self) -> None:
        self.binary.unlink()
        with self._patched_manifest():
            self.assertIsNone(tasks_api_client.feature_task_binary())

    def test_returns_none_when_a_source_file_is_newer_than_the_binary(self) -> None:
        _write(self.crate / "src" / "lib.rs", 3000.0)
        with self._patched_manifest():
            self.assertIsNone(tasks_api_client.feature_task_binary())

    def test_returns_none_when_the_manifest_is_newer_than_the_binary(self) -> None:
        _write(self.manifest, 3000.0)
        with self._patched_manifest():
            self.assertIsNone(tasks_api_client.feature_task_binary())

    def test_returns_none_when_the_lockfile_is_newer_than_the_binary(self) -> None:
        _write(self.crate / "Cargo.lock", 3000.0)
        with self._patched_manifest():
            self.assertIsNone(tasks_api_client.feature_task_binary())

    def test_ignores_the_target_directory_so_the_binary_cannot_see_itself(self) -> None:
        """The binary lives under target/; a newer sibling there is not a source."""
        _write(self.crate / "target" / "release" / "feature-task.d", 9000.0)
        _write(self.crate / "target" / "release" / "deps" / "feature_task-x.rlib", 9000.0)
        with self._patched_manifest():
            self.assertEqual(tasks_api_client.feature_task_binary(), self.binary)

    def test_ignores_pycache(self) -> None:
        _write(self.crate / "src" / "__pycache__" / "lib.cpython-314.pyc", 9000.0)
        with self._patched_manifest():
            self.assertEqual(tasks_api_client.feature_task_binary(), self.binary)

    def test_equal_mtimes_are_not_stale(self) -> None:
        """cargo rebuilds only when a source is STRICTLY newer; match that."""
        _write(self.crate / "src" / "lib.rs", 2000.0)
        with self._patched_manifest():
            self.assertEqual(tasks_api_client.feature_task_binary(), self.binary)

    def test_staleness_is_reported_on_stderr(self) -> None:
        """A silent rebuild is indistinguishable from a silent wrong verdict."""
        _write(self.crate / "src" / "lib.rs", 3000.0)
        err = io.StringIO()
        with self._patched_manifest(), contextlib.redirect_stderr(err):
            self.assertIsNone(tasks_api_client.feature_task_binary())
        self.assertIn("stale", err.getvalue())


class MintUsesThePrebuiltBinaryOnlyWhenItIsCurrentTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.crate = pathlib.Path(self._tmp.name) / "feature-task"
        (self.crate / "src").mkdir(parents=True)
        (self.crate / "target" / "release").mkdir(parents=True)
        self.manifest = self.crate / "Cargo.toml"
        self.binary = self.crate / "target" / "release" / "feature-task"
        _write(self.manifest, 1000.0)
        _write(self.crate / "src" / "lib.rs", 1000.0)
        _write(self.binary, 2000.0)
        self.captured: dict = {}

    def _patched_manifest(self):
        return patch.object(
            tasks_api_client, "feature_task_manifest", return_value=self.manifest
        )

    def _fake_run(self, cmd, **_kwargs):
        self.captured["cmd"] = list(cmd)

        class _Proc:
            returncode = 0
            stdout = '{"prNumber": 1304, "failures": []}'
            stderr = ""

        return _Proc()

    def _mint(self):
        with self._patched_manifest(), patch.object(
            tasks_api_client.subprocess, "run", self._fake_run
        ):
            return tasks_api_client.mint_qa_attestation(
                "task-id", "http://localhost:4001/api/v1"
            )

    def test_mint_runs_the_prebuilt_binary_when_it_is_current(self) -> None:
        self._mint()
        self.assertEqual(self.captured["cmd"][0], str(self.binary))
        self.assertNotIn("cargo", self.captured["cmd"])

    def test_mint_rebuilds_when_the_prebuilt_binary_is_stale(self) -> None:
        _write(self.crate / "src" / "lib.rs", 3000.0)
        with contextlib.redirect_stderr(io.StringIO()):
            attestation = self._mint()
        self.assertEqual(self.captured["cmd"][0], "cargo")
        self.assertIn("--release", self.captured["cmd"])
        self.assertIn(str(self.manifest), self.captured["cmd"])
        self.assertEqual(attestation.get("prNumber"), 1304)


if __name__ == "__main__":
    unittest.main()
