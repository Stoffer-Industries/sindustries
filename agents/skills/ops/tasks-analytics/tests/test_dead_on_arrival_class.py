"""Tests for the dead-on-arrival class detector.

Task 01e0958e AC4: the class has to be countable over the whole live
population and reported with its task ids. Before this detector existed the
class was measured by scratch scripts, and that path produced two published
WRONG numbers for the same class on two consecutive passes:

  * a detector that searched every comment's text for the marker tokens found
    the marker inside the lobster's own failure message (which quotes both
    tokens verbatim) and printed CLASS SIZE 0 for a class that was still 15;
  * a detector that scanned a task's comment HISTORY instead of its latest
    state counted released tasks as instances and printed 40.

These tests pin the two guards that make this detector correct, plus the
predicate itself and the baseline diff:

  1. only the LATEST `[lobster-state]` blob describes the current state,
  2. the marker test is anchored to a comment PREFIX, never a substring,
  3. the class predicate requires all three conditions,
  4. AC4's literal (broader) predicate is reported separately,
  5. a class size that differs from the previous pass's id list is flagged,
  6. a comment that is not a lobster-state marker is never parsed as one.
"""

import datetime
import importlib.util
import json
import pathlib
import sys
import unittest

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

SPEC = importlib.util.spec_from_file_location(
    "dead_on_arrival_class", SCRIPTS_DIR / "dead_on_arrival_class.py"
)
detector = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(detector)

FP = detector.DEAD_ON_ARRIVAL_FINGERPRINT


def _state_comment(state, created_at="2026-12-27T22:52:35.987Z", author="feature_task_lobster"):
    body = json.dumps(state, indent=2)
    return {
        "id": "comment-" + created_at,
        "createdAt": created_at,
        "author": author,
        "text": f"[lobster-state]\n```json\n{body}\n```",
    }


def _dead_state(**overrides):
    state = {
        "version": 1,
        "workflow": "code-task-workflow",
        "lastOrchestratedAt": None,
        "prUrls": [],
        "reviewFeedbackRoutedAt": None,
        "openclawNeeded": False,
        "openclawDone": False,
        "systemSpecPath": None,
        "noSystemSpecChangeReason": None,
        "failureFingerprint": FP,
        "specDriftUncheckApplied": None,
    }
    state.update(overrides)
    return state


class ParseLobsterStateTests(unittest.TestCase):
    def test_parses_a_marked_fenced_json_block(self):
        comment = _state_comment(_dead_state())
        state = detector.parse_lobster_state(comment["text"])
        self.assertIsNotNone(state)
        self.assertEqual(state["failureFingerprint"], FP)

    def test_a_non_lobster_comment_is_not_parsed(self):
        text = "[code-task-tech-design-checklist]\nMissing task comment `[tech-design] <url>`."
        self.assertIsNone(detector.parse_lobster_state(text))

    def test_a_lobster_comment_with_an_unparseable_block_is_none(self):
        text = "[lobster-state]\n```json\n{not json}\n```"
        self.assertIsNone(detector.parse_lobster_state(text))

    def test_a_lobster_comment_with_no_block_is_none(self):
        self.assertIsNone(detector.parse_lobster_state("[lobster-state]"))

    def test_empty_text_is_none(self):
        self.assertIsNone(detector.parse_lobster_state(""))


class LatestLobsterStateTests(unittest.TestCase):
    def test_only_the_latest_state_blob_is_returned(self):
        comments = [
            _state_comment(_dead_state(), created_at="2026-12-21T21:19:15.000Z"),
            _state_comment(
                _dead_state(failureFingerprint="Something else."),
                created_at="2026-12-27T22:52:35.987Z",
            ),
        ]
        state, at = detector.latest_lobster_state(comments)
        self.assertEqual(state["failureFingerprint"], "Something else.")
        self.assertEqual(at, "2026-12-27T22:52:35.987Z")

    def test_a_repaired_task_is_not_read_as_dead_from_its_history(self):
        """Trap 1: the history still carries the defect; the current state does not."""
        comments = [
            _state_comment(_dead_state(), created_at="2026-12-21T21:19:15.000Z"),
            _state_comment(
                _dead_state(
                    failureFingerprint="Missing `[implementer-prs]` task comment.",
                    lastOrchestratedAt="2026-12-27T12:52:42.000Z",
                ),
                created_at="2026-12-27T12:52:41.000Z",
            ),
        ]
        state, _at = detector.latest_lobster_state(comments)
        self.assertFalse(detector.is_dead_on_arrival(state))

    def test_comments_without_a_timestamp_never_win_the_latest_slot(self):
        comments = [
            {"text": "[lobster-state]\n```json\n{}\n```", "createdAt": None},
            _state_comment(_dead_state(), created_at="2026-01-01T00:00:00.000Z"),
        ]
        state, at = detector.latest_lobster_state(comments)
        self.assertEqual(at, "2026-01-01T00:00:00.000Z")
        self.assertEqual(state["failureFingerprint"], FP)

    def test_no_lobster_state_returns_none(self):
        state, at = detector.latest_lobster_state([{"text": "hello", "createdAt": "2026-01-01T00:00:00Z"}])
        self.assertIsNone(state)
        self.assertIsNone(at)


class HasMarkerTests(unittest.TestCase):
    def test_a_marker_comment_counts(self):
        self.assertTrue(detector.has_marker([{"text": "[tech-design] https://example.test/doc"}]))

    def test_a_waiver_marker_counts(self):
        self.assertTrue(
            detector.has_marker([{"text": "[tech-design-not-required] small fix"}])
        )

    def test_the_failure_message_does_not_count_as_a_marker(self):
        """Trap 2: the defect report quotes both marker tokens verbatim."""
        defect = {
            "text": (
                "[code-task-tech-design-checklist]\n"
                "Missing task comment `[tech-design] <url>` or "
                "`[tech-design-not-required] <reason>`."
            )
        }
        self.assertFalse(detector.has_marker([defect]))

    def test_a_marker_mention_inside_other_prose_does_not_count(self):
        prose = {"text": "Please add the [tech-design] link before starting."}
        self.assertFalse(detector.has_marker([prose]))

    def test_a_marker_comment_leading_whitespace_still_counts(self):
        self.assertTrue(detector.has_marker([{"text": "  [tech-design] https://x.test"}]))


class DeadOnArrivalPredicateTests(unittest.TestCase):
    def test_the_class_predicate_needs_all_three_conditions(self):
        self.assertTrue(detector.is_dead_on_arrival(_dead_state()))
        self.assertFalse(
            detector.is_dead_on_arrival(
                _dead_state(lastOrchestratedAt="2026-12-27T12:52:42.000Z")
            )
        )
        self.assertFalse(detector.is_dead_on_arrival(_dead_state(prUrls=["https://x.test/1"])))
        self.assertFalse(
            detector.is_dead_on_arrival(_dead_state(failureFingerprint="Something else."))
        )
        self.assertFalse(detector.is_dead_on_arrival(None))

    def test_a_longer_fingerprint_still_matches_by_prefix(self):
        state = _dead_state(failureFingerprint=FP + " Also missing a system spec.")
        self.assertTrue(detector.is_dead_on_arrival(state))

    def test_ac4s_literal_predicate_is_broader_than_the_marker_class(self):
        other = _dead_state(failureFingerprint="Implementer `Rowan` already has 2 active tasks.")
        self.assertFalse(detector.is_dead_on_arrival(other))
        self.assertTrue(detector.is_never_orchestrated_with_fingerprint(other))

    def test_the_literal_predicate_still_needs_no_orchestration_and_no_prs(self):
        self.assertFalse(
            detector.is_never_orchestrated_with_fingerprint(
                _dead_state(lastOrchestratedAt="2026-12-27T12:52:42.000Z")
            )
        )
        self.assertFalse(
            detector.is_never_orchestrated_with_fingerprint(_dead_state(prUrls=["https://x.test/1"]))
        )
        self.assertFalse(detector.is_never_orchestrated_with_fingerprint(_dead_state(failureFingerprint=None)))

    def test_a_state_without_a_failure_fingerprint_is_not_a_failure(self):
        self.assertFalse(detector.is_never_orchestrated_with_fingerprint(_dead_state(failureFingerprint=None)))


class ClassifyTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime.datetime(2026, 12, 28, 2, 30, tzinfo=datetime.timezone.utc)

    def test_classify_reports_the_instance_fields(self):
        row = {
            "id": "t1",
            "title": "A task",
            "assignee": "Rowan",
            "priority": "urgent",
            "status": "open",
            "createdAt": "2026-12-21T21:19:15.000Z",
        }
        detail = {"comments": [_state_comment(_dead_state())]}
        record = detector.classify(row, detail, self.now)
        self.assertTrue(record["deadOnArrival"])
        self.assertEqual(record["assignee"], "Rowan")
        self.assertAlmostEqual(record["ageDays"], 6.21, places=1)
        self.assertEqual(record["fingerprint"], FP)

    def test_classify_reports_a_task_with_no_lobster_state_as_not_dead(self):
        row = {"id": "t2", "createdAt": "2026-12-21T21:19:15.000Z"}
        record = detector.classify(row, {"comments": []}, self.now)
        self.assertFalse(record["deadOnArrival"])
        self.assertIsNone(record["lobsterStateAt"])


class BaselineComparisonTests(unittest.TestCase):
    def test_new_and_fixed_are_reported_separately(self):
        report = {"instances": [{"id": "a"}, {"id": "b"}]}
        diff = detector.compare_to_baseline(report, ["b", "c"])
        self.assertEqual(diff["new"], ["a"])
        self.assertEqual(diff["fixed"], ["c"])
        self.assertEqual(diff["unchanged"], ["b"])

    def test_an_unchanged_class_reports_no_movement(self):
        report = {"instances": [{"id": "a"}]}
        diff = detector.compare_to_baseline(report, ["a"])
        self.assertEqual(diff["new"], [])
        self.assertEqual(diff["fixed"], [])


if __name__ == "__main__":
    unittest.main()
