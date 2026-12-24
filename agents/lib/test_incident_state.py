"""Tests for agents.lib.incident_state — task 75ec1c8c.

Run from the repo root::

    python3 -m unittest agents.lib.test_incident_state -v

These tests do NOT require jsonschema for the hot-path cases (parse_file,
load_all_incidents, needs_tom). validate_with_schema is exercised in a
dedicated test that gracefully skips if jsonschema is not installed.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from textwrap import dedent
from unittest import mock

# Make the `agents` package importable when run directly from repo root.
_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from agents.lib import incident_state as ist  # noqa: E402


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

LEGACY_QUINN_OPS = {
    "ops": {
        "bookmark-tagger-acpx-401-silently-degraded": {
            "firstSeen": "2026-06-19T16:15:00Z",
            "lastCheckedAt": "2026-06-28T07:21:24.997602+00:00",
            "status": "resolved",
            "severity": "medium",
            "needsTom": False,
            "attempts": 5,
            "lastAction": "PR #104 merged.",
            "resolvedAt": "2026-06-25T23:49:28.032317+00:00",
            "escalatedAt": None,
            "linkedPr": "https://github.com/Stoffer-Industries/sindustries/pull/104",
            "followUp": ["Patch pr-open reviewer default"],
        },
        "tasks-api-prod-down": {
            "firstSeen": "2026-07-05T10:00:00Z",
            "lastCheckedAt": "2026-07-10T10:00:00Z",
            "status": "escalated",
            "severity": "critical",
            "needsTom": True,
            "attempts": 7,
            "lastAction": "Restart attempted.",
            "escalatedAt": "2026-07-09T12:00:00Z",
            "resolvedAt": None,
        },
    }
}

UNIFIED_QUINN_INCIDENTS = {
    "incidents": {
        "tasks-api-prod-down": {
            "owner": "quinn",
            "firstSeen": "2026-07-05T10:00:00Z",
            "lastCheckedAt": "2026-07-10T10:00:00Z",
            "status": "escalated",
            "severity": "critical",
            "needsTom": True,
            "attempts": 7,
            "escalatedAt": "2026-07-09T12:00:00Z",
            "resolvedAt": None,
            "nextRetryAt": None,
            "recurrenceCount": 0,
            "lastAction": "Restart attempted.",
            "details": {},
        }
    }
}

LEGACY_LOX_INCIDENTS = {
    "_meta": {"lastHeartbeatAt": "2026-07-11T04:30:00Z"},
    "incidents": {
        "bookmark-acpx-openai-401-no-scopes-2026-06-25": {
            "dailyReviewDate": "2026-06-25",
            "details": {"blastRadius": {"affectedBookmarks": 4}},
            "owner": "lox",
            "recurrenceCount": 1,
            "nextRetryAt": None,
            "status": "watching",
        },
        "firewall": {
            "owner": "lox",
            "recurrenceCount": 4,
            "nextRetryAt": "2026-07-12T10:00:00Z",
            "status": "repair_attempted",  # legacy Lox status; should normalize
        },
    },
}


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

class ParseFileTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmpdir = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write(self, name: str, payload: dict) -> Path:
        p = self.tmpdir / name
        p.write_text(json.dumps(payload))
        return p

    def test_parse_legacy_quinn_ops_returns_unified_shape(self):
        path = self._write("quinn-ops-state.json", LEGACY_QUINN_OPS)
        out = ist.parse_file(path)
        self.assertEqual(len(out), 2)
        for entry in out:
            self.assertEqual(entry["owner"], "quinn")
            self.assertIn("status", entry)
            self.assertIn("severity", entry)
            self.assertIn("attempts", entry)
            self.assertIn("recurrenceCount", entry)
            self.assertIn("details", entry)
            self.assertIn("nextRetryAt", entry)

    def test_parse_unified_quinn_returns_unified_shape(self):
        path = self._write("quinn-ops-state.json", UNIFIED_QUINN_INCIDENTS)
        out = ist.parse_file(path)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["owner"], "quinn")
        self.assertEqual(out[0]["status"], "escalated")
        self.assertEqual(out[0]["severity"], "critical")

    def test_parse_legacy_lox_returns_unified_shape(self):
        path = self._write("lox-incident-state.json", LEGACY_LOX_INCIDENTS)
        out = ist.parse_file(path)
        self.assertEqual(len(out), 2)
        # `firewall` had legacy `repair_attempted` status — should normalize.
        firewall = next(e for e in out if e.get("_slug") == "firewall")
        self.assertEqual(firewall["owner"], "lox")
        self.assertEqual(firewall["status"], "watching")  # normalized
        # Legacy Lox entry gained firstSeen (derived from dailyReviewDate for the
        # bookmark entry; the firewall entry has no dailyReviewDate so firstSeen
        # is `now`).
        self.assertIn("firstSeen", firewall)
        # Should have gained attempts/needsTom/severity.
        self.assertIn("attempts", firewall)
        self.assertIn("needsTom", firewall)
        self.assertIn("severity", firewall)

    def test_parse_lox_derives_first_seen_from_daily_review_date(self):
        path = self._write("lox-incident-state.json", LEGACY_LOX_INCIDENTS)
        out = ist.parse_file(path)
        bookmark = next(e for e in out if e.get("_slug", "").startswith("bookmark-acpx"))
        self.assertEqual(bookmark["firstSeen"], "2026-06-25T00:00:00Z")

    def test_parse_missing_file_returns_empty(self):
        out = ist.parse_file(self.tmpdir / "does-not-exist.json")
        self.assertEqual(out, [])

    def test_parse_malformed_json_returns_empty(self):
        path = self.tmpdir / "quinn-ops-state.json"
        path.write_text("{ this is not json")
        out = ist.parse_file(path)
        self.assertEqual(out, [])

    def test_parse_non_object_returns_empty(self):
        path = self.tmpdir / "quinn-ops-state.json"
        path.write_text("[1, 2, 3]")
        out = ist.parse_file(path)
        self.assertEqual(out, [])

    def test_parse_no_known_key_returns_empty(self):
        path = self.tmpdir / "quinn-ops-state.json"
        path.write_text(json.dumps({"somethingElse": {}}))
        out = ist.parse_file(path)
        self.assertEqual(out, [])

    def test_parse_non_object_entry_fails_the_file_rather_than_skipping_it(self):
        """A malformed entry is not safely skippable.

        Skipping it discarded a record that may be the critical one and still
        produced a verified zero, so the whole registry is now a read failure.
        The valid siblings are still kept: one bad record must not hide the
        incidents that did parse.
        """
        payload = {"incidents": {"good": {"owner": "quinn", "status": "watching"}, "bad": "not a dict"}}
        path = self.tmpdir / "quinn-ops-state.json"
        path.write_text(json.dumps(payload))
        read = ist.read_state_file(path, owner="quinn")
        self.assertTrue(read.failed)
        self.assertIn("`bad`", read.error)
        self.assertEqual([r["_slug"] for r in read.records], ["good"])
        out = ist.parse_file(path)
        self.assertEqual([r["_slug"] for r in out], ["good"])


class LoadAllIncidentsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmpdir = Path(self.tmp.name)
        (self.tmpdir / "brain" / "state").mkdir(parents=True)
        (self.tmpdir / "brain" / "state" / "quinn-ops-state.json").write_text(
            json.dumps(LEGACY_QUINN_OPS)
        )
        (self.tmpdir / "brain" / "state" / "lox-incident-state.json").write_text(
            json.dumps(LEGACY_LOX_INCIDENTS)
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_load_all_returns_flat_list(self):
        out = ist.load_all_incidents(workspace=self.tmpdir)
        # 2 Quinn + 2 Lox = 4
        self.assertEqual(len(out), 4)
        owners = {e["owner"] for e in out}
        self.assertEqual(owners, {"quinn", "lox"})

    def test_load_all_missing_files_returns_just_what_exists(self):
        (self.tmpdir / "brain" / "state" / "lox-incident-state.json").unlink()
        out = ist.load_all_incidents(workspace=self.tmpdir)
        self.assertEqual(len(out), 2)
        self.assertTrue(all(e["owner"] == "quinn" for e in out))


class StateFileReadFailuresTests(unittest.TestCase):
    """An unreadable state file is not an empty one.

    `parse_file` returns `[]` for both, so without a separate signal a
    read failure renders as a clean zero — the exact false negative that let
    the incident queue report "no active findings" for six days while iCloud
    had evicted both state files to dataless placeholders.
    """

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmpdir = Path(self.tmp.name)
        (self.tmpdir / "brain" / "state").mkdir(parents=True)
        (self.tmpdir / "brain" / "state" / "quinn-ops-state.json").write_text(
            json.dumps(LEGACY_QUINN_OPS)
        )
        (self.tmpdir / "brain" / "state" / "lox-incident-state.json").write_text(
            json.dumps(LEGACY_LOX_INCIDENTS)
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_readable_files_report_no_failures(self):
        self.assertEqual(ist.state_file_read_failures(workspace=self.tmpdir), [])

    def test_missing_files_are_not_failures(self):
        """No state file means genuinely no incidents — not a read failure."""
        (self.tmpdir / "brain" / "state" / "lox-incident-state.json").unlink()
        (self.tmpdir / "brain" / "state" / "quinn-ops-state.json").unlink()
        self.assertEqual(ist.state_file_read_failures(workspace=self.tmpdir), [])

    def test_unreadable_file_is_reported_as_a_failure(self):
        """The iCloud dataless-placeholder case: the read raises OSError."""
        target = self.tmpdir / "brain" / "state" / "quinn-ops-state.json"
        real_read_text = Path.read_text

        def fake_read_text(self, *args, **kwargs):
            if self == target:
                raise OSError(11, "Resource deadlock avoided")
            return real_read_text(self, *args, **kwargs)

        with mock.patch.object(Path, "read_text", fake_read_text):
            failures = ist.state_file_read_failures(workspace=self.tmpdir)

        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0]["owner"], "quinn")
        self.assertIn("Resource deadlock avoided", failures[0]["error"])
        self.assertIn("quinn-ops-state.json", failures[0]["path"])

    def test_malformed_json_is_reported_as_a_failure(self):
        """Malformed JSON is the same class of silent-empty as an unreadable file."""
        (self.tmpdir / "brain" / "state" / "lox-incident-state.json").write_text("{not json")
        failures = ist.state_file_read_failures(workspace=self.tmpdir)
        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0]["owner"], "lox")
        self.assertIn("JSONDecodeError", failures[0]["error"])

    def test_both_files_failing_are_both_reported(self):
        (self.tmpdir / "brain" / "state" / "quinn-ops-state.json").write_text("{not json")
        (self.tmpdir / "brain" / "state" / "lox-incident-state.json").write_text("{not json")
        failures = ist.state_file_read_failures(workspace=self.tmpdir)
        self.assertEqual({f["owner"] for f in failures}, {"quinn", "lox"})

    def test_shape_invalid_json_is_reported_as_a_failure(self):
        """Valid JSON in the wrong shape is malformed, not empty.

        The schema requires a top-level object with an `incidents` object.
        Anything else used to take a silent-empty path in `parse_file`, which
        is the same false zero this signal exists to close.
        """
        shapes = {
            "empty object": "{}",
            "incidents is a list": json.dumps({"incidents": []}),
            "top-level array": "[]",
            "top-level scalar": '"a string"',
            "no incidents container": json.dumps({"meta": {"beat": 7}}),
            "incidents is a string": json.dumps({"incidents": "nope"}),
        }
        for label, body in shapes.items():
            with self.subTest(shape=label):
                target = self.tmpdir / "brain" / "state" / "lox-incident-state.json"
                target.write_text(body)
                failures = ist.state_file_read_failures(workspace=self.tmpdir)
                self.assertEqual(len(failures), 1, f"{label} should be a failure")
                self.assertEqual(failures[0]["owner"], "lox")
                self.assertTrue(failures[0]["error"])

    def test_legacy_ops_container_is_a_valid_registry_shape(self):
        """The legacy `ops` container must not be reported as malformed."""
        target = self.tmpdir / "brain" / "state" / "quinn-ops-state.json"
        target.write_text(json.dumps({"ops": {"one": {"owner": "quinn", "status": "watching"}}}))
        failures = ist.state_file_read_failures(workspace=self.tmpdir)
        self.assertEqual(failures, [])

    def test_missing_file_is_missing_not_failed(self):
        """A missing file is genuinely empty — not a read failure."""
        (self.tmpdir / "brain" / "state" / "lox-incident-state.json").unlink()
        read = ist.read_state_file(
            self.tmpdir / "brain" / "state" / "lox-incident-state.json", owner="lox"
        )
        self.assertTrue(read.missing)
        self.assertFalse(read.failed)
        self.assertEqual(read.records, [])


class ReadStateFileTests(unittest.TestCase):
    """One read produces both the records and the failure reason."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmpdir = Path(self.tmp.name)
        (self.tmpdir / "brain" / "state").mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write(self, name: str, body: str) -> Path:
        target = self.tmpdir / "brain" / "state" / name
        target.write_text(body)
        return target

    def test_valid_registry_reports_ok_with_its_records(self):
        target = self._write(
            "quinn-ops-state.json",
            json.dumps({"incidents": {"one": {"owner": "quinn", "status": "watching"}}}),
        )
        read = ist.read_state_file(target, owner="quinn")
        self.assertEqual(read.status, ist.READ_OK)
        self.assertFalse(read.failed)
        self.assertEqual(len(read.records), 1)

    def test_malformed_json_reports_failed_with_no_records(self):
        target = self._write("quinn-ops-state.json", "{not json")
        read = ist.read_state_file(target, owner="quinn")
        self.assertTrue(read.failed)
        self.assertEqual(read.records, [])
        self.assertIn("JSONDecodeError", read.error)

    def test_non_utf8_file_reports_failed_rather_than_raising(self):
        """Invalid UTF-8 used to escape `parse_file` as an uncaught decode error."""
        target = self.tmpdir / "brain" / "state" / "quinn-ops-state.json"
        target.write_bytes(b"\xff\xfe\x00binary")
        read = ist.read_state_file(target, owner="quinn")
        self.assertTrue(read.failed)
        self.assertEqual(read.records, [])
        self.assertIn("UnicodeDecodeError", read.error)

    def test_malformed_entry_reports_failed_with_its_slug(self):
        """A non-object entry under `incidents` makes the registry unverifiable.

        Skipping it discarded a record that may be the critical one and still
        produced a verified zero — the same false-zero class this PR closes.
        """
        target = self._write(
            "quinn-ops-state.json",
            json.dumps({"incidents": {"critical-incident": "not-an-object"}}),
        )
        read = ist.read_state_file(target, owner="quinn")
        self.assertTrue(read.failed)
        self.assertEqual(read.records, [])
        self.assertIn("`critical-incident`", read.error)
        self.assertIn("str", read.error)

    def test_every_malformed_entry_is_named(self):
        """All bad slugs are reported, not just the first one found."""
        target = self._write(
            "quinn-ops-state.json",
            json.dumps({"incidents": {"a": "nope", "b": 7, "ok": {"owner": "quinn"}}}),
        )
        read = ist.read_state_file(target, owner="quinn")
        self.assertTrue(read.failed)
        self.assertIn("`a`", read.error)
        self.assertIn("`b`", read.error)

    def test_malformed_entry_keeps_the_valid_siblings(self):
        """One bad record must not hide the actionable incidents next to it.

        The file is still a read failure — the snapshot is not verified — but
        the records that did parse are retained so UNVERIFIED augments the
        summary instead of replacing known data.
        """
        target = self._write(
            "quinn-ops-state.json",
            json.dumps(
                {
                    "incidents": {
                        "critical-one": {
                            "owner": "quinn",
                            "status": "escalated",
                            "severity": "critical",
                            "needsTom": True,
                        },
                        "broken": "not-an-object",
                    }
                }
            ),
        )
        read = ist.read_state_file(target, owner="quinn")
        self.assertTrue(read.failed)
        self.assertIn("`broken`", read.error)
        self.assertEqual([r["_slug"] for r in read.records], ["critical-one"])

    def test_absent_registry_directory_is_a_failure_not_a_missing_file(self):
        """An unreachable registry location is not an empty registry.

        `brain/` is an iCloud-backed symlink; when it is not mounted — or the
        workspace path is wrong — both state files are "missing" while the
        registry is in fact unreachable. Reporting that as a verified clean
        zero is the unmounted variant of the same false zero.
        """
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "brain" / "state" / "quinn-ops-state.json"
            read = ist.read_state_file(target, owner="quinn")
            self.assertTrue(read.failed)
            self.assertFalse(read.missing)
            self.assertIn("registry directory not found", read.error)
            self.assertIn("brain/state", str(read.error))

    def test_a_missing_file_in_an_existing_registry_directory_is_still_missing(self):
        """The directory check must not turn a genuinely empty registry into a failure."""
        target = self.tmpdir / "brain" / "state" / "quinn-ops-state.json"
        read = ist.read_state_file(target, owner="quinn")
        self.assertTrue(read.missing)
        self.assertFalse(read.failed)
        self.assertEqual(read.records, [])

    def test_registry_with_a_malformed_entry_is_not_verified(self):
        """A malformed entry anywhere makes the whole registry unverified."""
        self._write(
            "quinn-ops-state.json",
            json.dumps({"incidents": {"critical-incident": "not-an-object"}}),
        )
        self._write("lox-incident-state.json", json.dumps({"incidents": {}}))
        registry = ist.read_registry(self.tmpdir)
        self.assertFalse(registry.verified)
        self.assertEqual(len(registry.failures), 1)
        self.assertEqual(registry.failures[0]["owner"], "quinn")
        self.assertIn("`critical-incident`", registry.failures[0]["error"])

    def test_read_registry_reads_each_file_once(self):
        self._write("quinn-ops-state.json", json.dumps({"incidents": {}}))
        self._write("lox-incident-state.json", json.dumps({"incidents": {}}))
        reads: list[str] = []
        original = Path.read_text

        def counting_read_text(self, *args, **kwargs):
            reads.append(self.name)
            return original(self, *args, **kwargs)

        with mock.patch.object(Path, "read_text", counting_read_text):
            registry = ist.read_registry(self.tmpdir)

        state_reads = [
            name
            for name in reads
            if name in ("quinn-ops-state.json", "lox-incident-state.json")
        ]
        self.assertEqual(
            sorted(state_reads),
            ["lox-incident-state.json", "quinn-ops-state.json"],
            "each state file must be read exactly once per registry pass",
        )
        self.assertTrue(registry.verified)
        self.assertEqual(registry.failures, [])


class WorkspaceDefaultTests(unittest.TestCase):
    """W29 audit [Low]: WORKSPACE_DEFAULT must not hard-code a laptop path."""

    def test_openclaw_workspace_env_override_is_used(self):
        sentinel = "/tmp/incident_state_env_override_test"
        with mock.patch.dict(os.environ, {"OPENCLAW_WORKSPACE": sentinel}, clear=False):
            # Reload the module so the module-level constant re-evaluates with
            # the patched env var. Patching os.environ alone does not refresh
            # already-bound names.
            import importlib
            reloaded = importlib.reload(ist)
            self.assertEqual(
                Path(reloaded.WORKSPACE_DEFAULT), Path(sentinel)
            )

    def test_home_fallback_when_env_unset(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("OPENCLAW_WORKSPACE", None)
            import importlib
            reloaded = importlib.reload(ist)
            expected = Path.home() / ".openclaw" / "workspace"
            self.assertEqual(Path(reloaded.WORKSPACE_DEFAULT), expected)


class NeedsTomTests(unittest.TestCase):
    def test_needs_tom_flags_needsTom_true(self):
        out = ist.needs_tom([
            {"owner": "quinn", "needsTom": True, "severity": "low", "status": "watching"},
        ])
        self.assertEqual(len(out), 1)

    def test_needs_tom_flags_high_severity(self):
        out = ist.needs_tom([
            {"owner": "quinn", "needsTom": False, "severity": "high", "status": "watching"},
            {"owner": "lox", "needsTom": False, "severity": "critical", "status": "watching"},
        ])
        self.assertEqual(len(out), 2)

    def test_needs_tom_skips_low_medium(self):
        out = ist.needs_tom([
            {"owner": "quinn", "needsTom": False, "severity": "low", "status": "watching"},
            {"owner": "quinn", "needsTom": False, "severity": "medium", "status": "watching"},
        ])
        self.assertEqual(len(out), 0)

    def test_needs_tom_skips_resolved(self):
        out = ist.needs_tom([
            {"owner": "quinn", "needsTom": False, "severity": "high", "status": "resolved"},
        ])
        self.assertEqual(len(out), 0)

    def test_needs_tom_skips_archived_and_task_scope(self):
        out = ist.needs_tom([
            {"owner": "quinn", "needsTom": True, "severity": "high", "status": "archived"},
            {"owner": "quinn", "needsTom": True, "severity": "high", "status": "watching", "scope": "task"},
        ])
        self.assertEqual(len(out), 0)

    def test_reportable_incidents_excludes_stale_and_keeps_fresh_system(self):
        now = datetime(2026, 10, 9, 0, 0, tzinfo=timezone.utc)
        out = ist.reportable_incidents([
            {"_slug": "fresh", "status": "watching", "lastCheckedAt": "2026-10-08T12:00:00Z"},
            {"_slug": "stale", "status": "watching", "lastCheckedAt": "2026-10-05T23:59:00Z"},
            {"_slug": "task", "status": "watching", "scope": "task", "lastCheckedAt": "2026-10-08T12:00:00Z"},
            {"_slug": "archived", "status": "archived", "lastCheckedAt": "2026-10-08T12:00:00Z"},
        ], now=now)
        self.assertEqual([entry["_slug"] for entry in out], ["fresh"])


class StalePartitionTests(unittest.TestCase):
    """The 72 h window must not drop an entry in silence.

    The window itself is sound policy — a stale observation is not current
    work. The drop used to be *silent*: nothing downstream could see the
    dropped set, so a needs-Tom finding could age out of the queue with
    nothing published about it. The stale set is retained and marked instead.
    """

    NOW = datetime(2026, 10, 21, 4, 50, tzinfo=timezone.utc)

    def _record(self, slug: str, **overrides) -> dict:
        base = {
            "_slug": slug,
            "owner": "quinn",
            "status": "watching",
            "severity": "medium",
            "needsTom": False,
            "lastCheckedAt": self.NOW.isoformat(),
        }
        base.update(overrides)
        return base

    def test_partition_splits_fresh_from_stale(self):
        partition = ist.partition_incidents([
            self._record("stale", lastCheckedAt="2026-10-17T04:49:00Z"),
            self._record("fresh"),
        ], now=self.NOW)
        self.assertEqual([e["_slug"] for e in partition["fresh"]], ["fresh"])
        self.assertEqual([e["_slug"] for e in partition["stale"]], ["stale"])

    def test_buckets_are_disjoint_and_exhaustive(self):
        partition = ist.partition_incidents([
            self._record("fresh"),
            self._record("stale", lastCheckedAt="2026-10-17T04:49:00Z"),
            self._record("resolved-stale", status="resolved", lastCheckedAt="2026-10-17T04:49:00Z"),
            self._record("archived", status="archived"),
            self._record("task", scope="task"),
        ], now=self.NOW)
        self.assertEqual([e["_slug"] for e in partition["fresh"]], ["fresh"])
        self.assertEqual([e["_slug"] for e in partition["stale"]], ["stale"])
        # A resolved entry is not resurrected by ageing, and a task-scoped
        # record never enters the operator queue.
        self.assertEqual(len(partition["fresh"]) + len(partition["stale"]), 2)

    def test_stale_marker_and_stale_since(self):
        partition = ist.partition_incidents([
            self._record("stale", lastCheckedAt="2026-10-17T04:49:00Z"),
            self._record("fresh"),
        ], now=self.NOW)
        stale_out = partition["stale"][0]
        fresh_out = partition["fresh"][0]
        self.assertIs(stale_out["stale"], True)
        # staleSince is the instant the record crossed the window, not the
        # observation time and not "now" — it is stable across renders.
        self.assertEqual(stale_out["staleSince"], "2026-10-20T04:49:00+00:00")
        self.assertIs(fresh_out["stale"], False)
        self.assertIsNone(fresh_out["staleSince"])

    def test_reportable_incidents_still_excludes_stale(self):
        # The change is additive, not a behaviour flip: every existing
        # caller's numbers must not move.
        out = ist.reportable_incidents([
            self._record("stale", lastCheckedAt="2026-10-17T04:49:00Z"),
            self._record("fresh"),
        ], now=self.NOW)
        self.assertEqual([e["_slug"] for e in out], ["fresh"])

    def test_stale_incidents_returns_the_dropped_set(self):
        out = ist.stale_incidents([
            self._record("stale", lastCheckedAt="2026-10-17T04:49:00Z"),
            self._record("fresh"),
        ], now=self.NOW)
        self.assertEqual([e["_slug"] for e in out], ["stale"])
        self.assertIs(out[0]["stale"], True)

    def test_needs_tom_can_surface_an_aged_finding(self):
        records = [self._record("aged", needsTom=True, severity="critical",
                                 lastCheckedAt="2026-10-17T04:49:00Z")]
        self.assertEqual(len(ist.needs_tom(records, now=self.NOW)), 0)
        self.assertEqual(len(ist.needs_tom(records, now=self.NOW, include_stale=True)), 1)

    def test_missing_timestamp_is_fresh(self):
        record = self._record("legacy")
        record.pop("lastCheckedAt")
        partition = ist.partition_incidents([record], now=self.NOW)
        self.assertEqual(len(partition["fresh"]), 1)
        self.assertEqual(len(partition["stale"]), 0)


class ValidateWithSchemaTests(unittest.TestCase):
    def test_validate_unified_state_passes(self):
        # May skip if jsonschema not installed.
        try:
            ist.validate_with_schema(UNIFIED_QUINN_INCIDENTS)
        except ist.IncidentStateError as exc:
            if "jsonschema" in str(exc):
                self.skipTest(f"jsonschema not installed: {exc}")
            raise

    def test_validate_rejects_legacy_ops_key(self):
        try:
            import jsonschema  # noqa: F401
        except ImportError:
            self.skipTest("jsonschema not installed")
        with self.assertRaises(Exception):
            ist.validate_with_schema(LEGACY_QUINN_OPS)

    def test_validate_requires_owner(self):
        try:
            import jsonschema  # noqa: F401
        except ImportError:
            self.skipTest("jsonschema not installed")
        bad = {"incidents": {"x": {"status": "watching"}}}  # missing owner
        with self.assertRaises(Exception):
            ist.validate_with_schema(bad)

    def test_validate_accepts_linkedPr_as_array(self):
        # Quinn sometimes records multiple PRs for the same incident. The
        # schema must accept both string and array.
        try:
            import jsonschema  # noqa: F401
        except ImportError:
            self.skipTest("jsonschema not installed")
        state = {"incidents": {"x": {
            "owner": "quinn",
            "status": "resolved",
            "linkedPr": ["https://github.com/a/b/pull/1", "https://github.com/a/b/pull/2"],
        }}}
        ist.validate_with_schema(state)  # should not raise


class RoundTripTests(unittest.TestCase):
    def test_round_trip_idempotency(self):
        """parse_file -> write back -> parse_file again yields the same list."""
        with tempfile.TemporaryDirectory() as tmp:
            tmpdir = Path(tmp)
            (tmpdir / "brain" / "state").mkdir(parents=True)
            qpath = tmpdir / "brain" / "state" / "quinn-ops-state.json"
            qpath.write_text(json.dumps(LEGACY_QUINN_OPS))
            first = ist.parse_file(qpath)
            # Write back in unified shape.
            unified = {"incidents": {e["_slug"]: {k: v for k, v in e.items() if k != "_slug"} for e in first}}
            qpath.write_text(json.dumps(unified))
            second = ist.parse_file(qpath)
            # Sort by slug for comparison.
            first.sort(key=lambda e: e["_slug"])
            second.sort(key=lambda e: e["_slug"])
            self.assertEqual(len(first), len(second))
            for a, b in zip(first, second):
                # All non-_slug fields should match.
                a_clean = {k: v for k, v in a.items() if k != "_slug"}
                b_clean = {k: v for k, v in b.items() if k != "_slug"}
                self.assertEqual(a_clean, b_clean)


class DecidedTerminalStateTests(unittest.TestCase):
    """A `decided` entry is terminal and must never be re-armed.

    Task 79b67168. The load-bearing assertion is
    `test_decided_survives_normalisation`: extending only the JSON Schema
    enum would leave `_coerce_status()` rewriting a written `decided` back
    to `watching`, which is exactly the re-measure-forever behaviour this
    state exists to remove.
    """

    def _entry(self, **overrides) -> dict:
        entry = {
            "owner": "quinn",
            "status": "decided",
            "severity": "medium",
            "needsTom": False,
            "firstSeen": "2026-12-01T00:00:00+00:00",
            "lastCheckedAt": "2026-12-22T00:00:00+00:00",
        }
        entry.update(overrides)
        return entry

    def test_schema_enum_contains_decided(self):
        schema = json.loads(ist.SCHEMA_PATH_DEFAULT.read_text())
        status = schema["$defs"]["incident"]["properties"]["status"]
        self.assertIn("decided", status["enum"])
        self.assertIn("decided", status["description"])

    def test_decided_is_a_valid_schema_status(self):
        try:
            import jsonschema  # noqa: F401
        except ImportError:
            self.skipTest("jsonschema not installed")
        ist.validate_with_schema({"incidents": {"decided-entry": self._entry()}})

    def test_decided_survives_normalisation(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmpdir = Path(tmp)
            (tmpdir / "brain" / "state").mkdir(parents=True)
            path = tmpdir / "brain" / "state" / "quinn-ops-state.json"
            path.write_text(json.dumps({"incidents": {"decided-entry": self._entry()}}))
            parsed = ist.parse_file(path)
        self.assertEqual(len(parsed), 1)
        self.assertEqual(parsed[0]["status"], "decided")

    def test_decided_is_not_active(self):
        entries = [
            {"status": "decided"},
            {"status": "resolved"},
            {"status": "false_positive"},
            {"status": "archived"},
            {"status": "watching"},
            {"status": "escalated"},
        ]
        self.assertEqual(
            [e["status"] for e in ist.active_incidents(entries)],
            ["watching", "escalated"],
        )

    def test_decided_is_not_reportable(self):
        entry = self._entry(
            severity="critical",
            needsTom=True,
            lastCheckedAt=datetime.now(timezone.utc).isoformat(),
        )
        self.assertEqual(ist.reportable_incidents([entry]), [])
        self.assertEqual(ist.needs_tom([entry]), [])

    def test_decided_entries_are_never_re_armed(self):
        self.assertIn("decided", ist.INACTIVE_STATUSES)
        mixed = [
            {"status": "decided"},
            {"status": "watching"},
            {"status": "resolved"},
        ]
        self.assertEqual(
            [e["status"] for e in ist.active_incidents(mixed)],
            ["watching"],
        )

    def test_archiver_leaves_a_decided_record_alone(self):
        """The archiver must not rewrite a decided record to archived.

        The archiver retires task-derived and stale records by rewriting them
        to `status: "archived"`. A decided record is already inactive, so it
        must be skipped: rewriting it would destroy the operator's decision
        and make it indistinguishable from an ordinary archive.
        """
        import importlib.util

        archiver_path = _REPO_ROOT / "scripts" / "ops" / "archive_incident_state.py"
        spec = importlib.util.spec_from_file_location("archive_incident_state", archiver_path)
        archiver = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(archiver)

        with tempfile.TemporaryDirectory() as tmp:
            workspace = Path(tmp)
            state_dir = workspace / "brain" / "state"
            state_dir.mkdir(parents=True)
            state_file = state_dir / "quinn-ops-state.json"
            state_file.write_text(json.dumps({"incidents": {
                "task-lobsters-decided-entry": {
                    "owner": "quinn",
                    "status": "decided",
                    "severity": "medium",
                    "lastCheckedAt": "2020-01-01T00:00:00+00:00",
                },
            }}))
            argv = sys.argv
            sys.argv = ["archive_incident_state.py", "--workspace", str(workspace), "--apply"]
            try:
                archiver.main()
            finally:
                sys.argv = argv
            written = json.loads(state_file.read_text())
        entry = written["incidents"]["task-lobsters-decided-entry"]
        self.assertEqual(entry["status"], "decided")
        self.assertNotIn("archivedAt", entry)

    def test_agent_incidents_doc_documents_the_decided_state(self):
        doc = (_REPO_ROOT / "docs" / "systems" / "agent-incidents.md").read_text()
        self.assertIn('"decided"', doc)
        self.assertIn("Marking an incident decided", doc)
        self.assertIn("never re-arms", doc)

if __name__ == "__main__":
    unittest.main()
