"""Unit tests for the shared `feature-task` binary freshness resolver.

This module is the single answer to "is the `feature-task` binary current
with the source tree?", used by both `agents/evals/graders.py` and
`agents/skills/ops/tasks-api/tasks_api_client.py`. The behavioural contract
each caller needs is pinned in its own test file
(`agents/evals/tests/test_evals.py`'s `FeatureTaskBinaryTests`,
`agents/skills/ops/tasks-api/tests/test_feature_task_binary_freshness.py`);
this file covers the shared module's own contract directly, including the
one behaviour neither caller's old implementation had: failing closed when
no source file is discoverable at all.
"""

import os
import pathlib
import tempfile
import unittest

from feature_task_binary import feature_task_binary, feature_task_source_mtime


def _write(path: pathlib.Path, mtime: float) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("placeholder", encoding="utf-8")
    os.utime(path, (mtime, mtime))


class FeatureTaskSourceMtimeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.crate = pathlib.Path(self._tmp.name)
        (self.crate / "src").mkdir()

    def test_zero_when_no_source_exists(self) -> None:
        self.assertEqual(feature_task_source_mtime(self.crate), 0.0)

    def test_scans_rs_files_under_src(self) -> None:
        _write(self.crate / "src" / "lib.rs", 1000.0)
        self.assertEqual(feature_task_source_mtime(self.crate), 1000.0)

    def test_scans_nested_rs_files_under_src(self) -> None:
        _write(self.crate / "src" / "sub" / "mod.rs", 1500.0)
        self.assertEqual(feature_task_source_mtime(self.crate), 1500.0)

    def test_includes_cargo_toml_at_crate_root(self) -> None:
        _write(self.crate / "Cargo.toml", 2000.0)
        self.assertEqual(feature_task_source_mtime(self.crate), 2000.0)

    def test_includes_cargo_lock_at_crate_root(self) -> None:
        _write(self.crate / "Cargo.lock", 2500.0)
        self.assertEqual(feature_task_source_mtime(self.crate), 2500.0)

    def test_ignores_non_rs_files_under_src(self) -> None:
        _write(self.crate / "src" / "lib.rs", 1000.0)
        _write(self.crate / "src" / "__pycache__" / "x.pyc", 9000.0)
        self.assertEqual(feature_task_source_mtime(self.crate), 1000.0)

    def test_never_walks_target(self) -> None:
        """A stray newer file under target/ must never count as a source -
        scoping the scan to src/**/*.rs + the two manifest files achieves
        this by construction (the scan never visits target/ at all), unlike
        a directory walk with an ignore list."""
        _write(self.crate / "src" / "lib.rs", 1000.0)
        _write(self.crate / "target" / "release" / "feature-task.d", 9000.0)
        self.assertEqual(feature_task_source_mtime(self.crate), 1000.0)


class FeatureTaskBinaryFailsClosedTest(unittest.TestCase):
    """The one behaviour neither prior implementation had: a checkout with
    no discoverable source must never be treated as having a current
    binary, even if a binary file happens to exist."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.crate = pathlib.Path(self._tmp.name)
        (self.crate / "src").mkdir()
        (self.crate / "target" / "release").mkdir(parents=True)

    def test_no_source_means_no_binary_even_if_one_exists(self) -> None:
        _write(self.crate / "target" / "release" / "feature-task", 5000.0)
        self.assertIsNone(feature_task_binary(self.crate))

    def test_no_source_means_no_binary_under_any_profile(self) -> None:
        _write(self.crate / "target" / "debug" / "feature-task", 5000.0)
        self.assertIsNone(
            feature_task_binary(self.crate, profiles=("debug", "release"))
        )


class FeatureTaskBinaryProfileOrderTest(unittest.TestCase):
    """`profiles` lets each caller keep its own pre-existing preference:
    the eval grader checks debug-or-release, the tasks-api mint path
    checks release only."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.crate = pathlib.Path(self._tmp.name)
        (self.crate / "src").mkdir()
        _write(self.crate / "src" / "lib.rs", 1000.0)

    def test_default_profile_is_release_only(self) -> None:
        debug_bin = self.crate / "target" / "debug" / "feature-task"
        _write(debug_bin, 2000.0)
        self.assertIsNone(feature_task_binary(self.crate))

    def test_debug_then_release_prefers_debug_when_both_current(self) -> None:
        debug_bin = self.crate / "target" / "debug" / "feature-task"
        release_bin = self.crate / "target" / "release" / "feature-task"
        _write(debug_bin, 2000.0)
        _write(release_bin, 2000.0)
        self.assertEqual(
            feature_task_binary(self.crate, profiles=("debug", "release")),
            debug_bin,
        )

    def test_debug_then_release_falls_through_a_stale_debug_to_a_current_release(
        self,
    ) -> None:
        debug_bin = self.crate / "target" / "debug" / "feature-task"
        release_bin = self.crate / "target" / "release" / "feature-task"
        _write(debug_bin, 500.0)  # stale
        _write(release_bin, 2000.0)  # current
        self.assertEqual(
            feature_task_binary(self.crate, profiles=("debug", "release")),
            release_bin,
        )


class FeatureTaskBinaryOnStaleTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.crate = pathlib.Path(self._tmp.name)
        (self.crate / "src").mkdir()
        (self.crate / "target" / "release").mkdir(parents=True)
        _write(self.crate / "src" / "lib.rs", 1000.0)
        _write(self.crate / "target" / "release" / "feature-task", 500.0)

    def test_on_stale_is_called_with_the_binary_and_both_mtimes(self) -> None:
        calls: list = []
        result = feature_task_binary(
            self.crate, on_stale=lambda *args: calls.append(args)
        )
        self.assertIsNone(result)
        self.assertEqual(len(calls), 1)
        binary, binary_mtime, source_mtime = calls[0]
        self.assertEqual(binary, self.crate / "target" / "release" / "feature-task")
        self.assertEqual(binary_mtime, 500.0)
        self.assertEqual(source_mtime, 1000.0)

    def test_on_stale_is_not_called_when_the_binary_is_current(self) -> None:
        _write(self.crate / "target" / "release" / "feature-task", 2000.0)
        calls: list = []
        result = feature_task_binary(
            self.crate, on_stale=lambda *args: calls.append(args)
        )
        self.assertIsNotNone(result)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
