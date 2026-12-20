#!/usr/bin/env python3
"""Unit tests for the AC2 compact-vs-full measurement script.

Run by CI:
    python -m unittest discover -s agents/skills/ops/tasks-api/tests -p 'test_*.py'

These tests never touch the network: the byte accounting is exercised against a
stub opener that returns canned bodies, so the ratio logic and the floor
verdict are provable in CI without a live token.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import pathlib
import re
import unittest
from contextlib import redirect_stdout
from unittest import mock

SCRIPT = (
    pathlib.Path(__file__).resolve().parents[1]
    / "scripts"
    / "measure-compact-projection-size.py"
)


def load_module():
    spec = importlib.util.spec_from_file_location("measure_compact_projection_size", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


m = load_module()


class FakeResponse:
    def __init__(
        self, body: bytes, status: int = 200, headers: dict | None = None
    ) -> None:
        self._body = body
        self.status = status
        self.headers = headers or {}

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeOpener:
    """Serves canned bodies per path so byte accounting can be asserted.

    A route value is a (status, body) pair for every method, or a dict keyed
    by HTTP method for routes whose methods answer differently: a HEAD probe
    announces a size in `Content-Length` and transfers no body.
    """

    def __init__(self, routes: dict) -> None:
        self.routes = routes
        self.paths: list[str] = []
        self.methods: list[str] = []

    def open(self, request, timeout=None):
        path = request.full_url.split("?", 1)[0]
        method = request.get_method()
        self.paths.append(path)
        self.methods.append(method)
        route = self.routes.get(path)
        if route is None:
            raise m.urllib.error.HTTPError(path, 404, "not found", None, None)
        if isinstance(route, dict):
            if method not in route:
                raise m.urllib.error.HTTPError(
                    path, 405, "method not allowed", None, None
                )
            route = route[method]
        status, body = route[0], route[1]
        headers = route[2] if len(route) > 2 else {}
        return FakeResponse(body, status, headers)


class RatioTests(unittest.TestCase):
    def test_ratio_is_full_bytes_per_compact_byte(self):
        self.assertAlmostEqual(m.ratio(85186, 3136), 85186 / 3136, places=6)

    def test_ratio_rejects_a_zero_byte_compact_response(self):
        with self.assertRaises(m.MeasurementError):
            m.ratio(85186, 0)

    def test_ratio_rejects_a_zero_byte_full_response(self):
        with self.assertRaises(m.MeasurementError):
            m.ratio(0, 3136)


class VerdictTests(unittest.TestCase):
    def test_verdict_passes_at_the_ac_floor(self):
        result = m.verdict(100000, 10000)
        self.assertTrue(result["passesFloor"])
        self.assertEqual(result["ratio"], 10.0)

    def test_verdict_fails_below_the_ac_floor(self):
        result = m.verdict(9999, 10000)
        self.assertFalse(result["passesFloor"])

    def test_verdict_reports_the_recorded_baseline(self):
        result = m.verdict(85186, 3136)
        self.assertEqual(result["baselineFullBytes"], 85186)
        self.assertEqual(result["baselineCompactBytes"], 3136)
        self.assertTrue(result["holdsBaseline"])

    def test_verdict_flags_a_ratio_below_the_recorded_baseline(self):
        # 12.75x clears the AC's 10x floor but not the 27.16x baseline.
        result = m.verdict(40000, 3136)
        self.assertTrue(result["passesFloor"])
        self.assertFalse(result["holdsBaseline"])

    def test_verdict_honours_a_custom_floor(self):
        result = m.verdict(20000, 3136, min_ratio=20.0)
        self.assertFalse(result["passesFloor"])


class MeasureTests(unittest.TestCase):
    def test_measure_counts_transferred_body_bytes_for_both_routes(self):
        client = m.TasksApi("https://example.invalid", "token")
        client.opener = FakeOpener(
            {
                "https://example.invalid/tasks/task-1": (200, b"x" * 5000),
                "https://example.invalid/tasks/task-1/workflow-projection": (200, b"y" * 500),
            }
        )
        result = client.measure("task-1")
        self.assertEqual(result["fullBytes"], 5000)
        self.assertEqual(result["compactBytes"], 500)
        self.assertEqual(result["ratio"], 10.0)
        self.assertTrue(result["passesFloor"])
        self.assertEqual(
            client.opener.paths,
            [
                "https://example.invalid/tasks/task-1",
                "https://example.invalid/tasks/task-1/workflow-projection",
            ],
        )

    def test_measure_grades_against_the_clients_requested_floor(self):
        client = m.TasksApi("https://example.invalid", "token", min_ratio=20.0)
        client.opener = FakeOpener(
            {
                "https://example.invalid/tasks/task-1": (200, b"x" * 40000),
                "https://example.invalid/tasks/task-1/workflow-projection": (200, b"y" * 3136),
            }
        )
        result = client.measure("task-1")
        self.assertAlmostEqual(result["ratio"], 12.755, places=2)
        self.assertFalse(result["passesFloor"])

    def test_measure_grades_against_the_clients_requested_baseline(self):
        client = m.TasksApi(
            "https://example.invalid", "token", baseline_full=100000, baseline_compact=1000
        )
        client.opener = FakeOpener(
            {
                "https://example.invalid/tasks/task-1": (200, b"x" * 40000),
                "https://example.invalid/tasks/task-1/workflow-projection": (200, b"y" * 3136),
            }
        )
        result = client.measure("task-1")
        self.assertEqual(result["baselineRatio"], 100.0)
        self.assertFalse(result["holdsBaseline"])

    def test_measure_raises_on_a_missing_route(self):
        client = m.TasksApi("https://example.invalid", "token")
        client.opener = FakeOpener({})
        with self.assertRaises(m.MeasurementError):
            client.measure("task-1")

    def test_list_candidates_walks_the_board_list_route(self):
        client = m.TasksApi("https://example.invalid", "token")
        page = b'{"data":[{"id":"a"},{"id":"b"}],"page":{"nextCursor":"c1"}}'
        client.opener = FakeOpener({"https://example.invalid/tasks": (200, page)})
        self.assertEqual(client.list_candidates(5), ["a", "b"])


class ReportTests(unittest.TestCase):
    def test_report_returns_zero_when_every_task_clears_the_floor(self):
        measurements = [m.verdict(85186, 3136), m.verdict(40000, 1000)]
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            status = m.report(measurements, 10.0)
        self.assertEqual(status, 0)
        self.assertIn("PASS", buffer.getvalue())

    def test_report_returns_one_when_a_task_fails_the_floor(self):
        measurements = [m.verdict(85186, 3136), m.verdict(9999, 10000)]
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            status = m.report(measurements, 10.0)
        self.assertEqual(status, 1)
        self.assertIn("FAIL", buffer.getvalue())

    def test_report_returns_one_when_a_candidate_could_not_be_measured(self):
        measurements = [m.verdict(40000, 1000)]
        errors = [{"taskId": "task-2", "error": "GET /tasks/task-2 -> HTTP 404"}]
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            status = m.report(measurements, 10.0, errors)
        self.assertEqual(status, 1)
        self.assertIn("could not be measured", buffer.getvalue())

    def test_report_returns_one_when_nothing_was_measured(self):
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            status = m.report([], 10.0)
        self.assertEqual(status, 1)


class MainTests(unittest.TestCase):
    def test_main_fails_closed_without_credentials(self):
        environment = {
            key: value
            for key, value in os.environ.items()
            if key not in ("TASKS_API_BASE_URL", "ROWAN_TASKS_API_APPROVAL_TOKEN")
        }
        with mock.patch.dict(os.environ, environment, clear=True):
            buffer = io.StringIO()
            with redirect_stdout(buffer):
                status = m.main([])
        self.assertEqual(status, 2)

    def test_main_reports_the_measured_ratio_for_a_named_task(self):
        environment = dict(os.environ)
        environment["TASKS_API_BASE_URL"] = "https://example.invalid"
        environment["ROWAN_TASKS_API_APPROVAL_TOKEN"] = "token"
        fake = FakeOpener(
            {
                "https://example.invalid/tasks/task-1": (200, b"x" * 85186),
                "https://example.invalid/tasks/task-1/workflow-projection": (200, b"y" * 3136),
            }
        )
        class StubTasksApi(m.TasksApi):
            def __init__(
                self,
                base_url,
                token,
                timeout=60,
                min_ratio=m.MIN_RATIO,
                baseline_full=m.BASELINE_FULL_BYTES,
                baseline_compact=m.BASELINE_COMPACT_BYTES,
            ):
                self.base_url = base_url.rstrip("/")
                self.token = token
                self.timeout = timeout
                self.min_ratio = min_ratio
                self.baseline_full = baseline_full
                self.baseline_compact = baseline_compact
                self.opener = fake

        with mock.patch.dict(os.environ, environment, clear=True):
            with mock.patch.object(m, "TasksApi", StubTasksApi):
                buffer = io.StringIO()
                with redirect_stdout(buffer):
                    status = m.main(["--task-id", "task-1"])
        self.assertEqual(status, 0)
        self.assertIn("PASS", buffer.getvalue())


    def _stub_for(self, fake):
        class StubTasksApi(m.TasksApi):
            def __init__(
                self,
                base_url,
                token,
                timeout=60,
                min_ratio=m.MIN_RATIO,
                baseline_full=m.BASELINE_FULL_BYTES,
                baseline_compact=m.BASELINE_COMPACT_BYTES,
            ):
                self.base_url = base_url.rstrip("/")
                self.token = token
                self.timeout = timeout
                self.min_ratio = min_ratio
                self.baseline_full = baseline_full
                self.baseline_compact = baseline_compact
                self.opener = fake

        return StubTasksApi

    def _environment(self):
        environment = dict(os.environ)
        environment["TASKS_API_BASE_URL"] = "https://example.invalid"
        environment["ROWAN_TASKS_API_APPROVAL_TOKEN"] = "token"
        return environment

    def test_main_applies_the_requested_floor_to_the_verdict(self):
        """--min-ratio must reach the verdict: 12.76x must not pass a 20x floor."""
        fake = FakeOpener(
            {
                "https://example.invalid/tasks/task-1": (200, b"x" * 40000),
                "https://example.invalid/tasks/task-1/workflow-projection": (200, b"y" * 3136),
            }
        )
        with mock.patch.dict(os.environ, self._environment(), clear=True):
            with mock.patch.object(m, "TasksApi", self._stub_for(fake)):
                buffer = io.StringIO()
                with redirect_stdout(buffer):
                    status = m.main(["--task-id", "task-1", "--min-ratio", "20"])
        self.assertEqual(status, 1)
        self.assertNotIn("PASS:", buffer.getvalue())

    def test_main_applies_the_requested_baseline_to_the_verdict(self):
        """--baseline-full/--baseline-compact must reach the verdict."""
        fake = FakeOpener(
            {
                "https://example.invalid/tasks/task-1": (200, b"x" * 40000),
                "https://example.invalid/tasks/task-1/workflow-projection": (200, b"y" * 3136),
            }
        )
        with mock.patch.dict(os.environ, self._environment(), clear=True):
            with mock.patch.object(m, "TasksApi", self._stub_for(fake)):
                buffer = io.StringIO()
                with redirect_stdout(buffer):
                    status = m.main(
                        [
                            "--task-id",
                            "task-1",
                            "--baseline-full",
                            "100000",
                            "--baseline-compact",
                            "1000",
                            "--json",
                        ]
                    )
        payload = json.loads(buffer.getvalue())
        self.assertEqual(payload["baselineFullBytes"], 100000)
        self.assertEqual(payload["baselineCompactBytes"], 1000)
        self.assertEqual(payload["measurements"][0]["baselineRatio"], 100.0)
        self.assertFalse(payload["measurements"][0]["holdsBaseline"])
        self.assertEqual(status, 0)

    def test_main_fails_closed_when_a_candidate_cannot_be_measured(self):
        """An unmeasured candidate is an unknown ratio, not a pass."""
        fake = FakeOpener(
            {
                "https://example.invalid/tasks/task-1": (200, b"x" * 40000),
                "https://example.invalid/tasks/task-1/workflow-projection": (200, b"y" * 1000),
            }
        )
        with mock.patch.dict(os.environ, self._environment(), clear=True):
            with mock.patch.object(m, "TasksApi", self._stub_for(fake)):
                buffer = io.StringIO()
                with redirect_stdout(buffer):
                    status = m.main(["--task-id", "task-1", "--task-id", "task-2"])
        self.assertEqual(status, 1)
        self.assertIn("could not be measured", buffer.getvalue())
        self.assertNotIn("PASS:", buffer.getvalue())


class HeadRankTests(unittest.TestCase):
    """The body-free ranking mode and the probes it depends on."""

    def _client(self, routes):
        client = m.TasksApi("https://example.invalid", "token")
        client.opener = FakeOpener(routes)
        return client

    def test_head_size_reads_the_content_length_header(self):
        client = self._client(
            {
                "https://example.invalid/tasks/task-1": {
                    "HEAD": (200, b"", {"Content-Length": "551976"}),
                }
            }
        )
        self.assertEqual(client.head_size("task-1"), 551976)

    def test_head_size_fails_closed_without_a_content_length(self):
        client = self._client(
            {"https://example.invalid/tasks/task-1": {"HEAD": (200, b"", {})}}
        )
        with self.assertRaises(m.MeasurementError):
            client.head_size("task-1")

    def test_head_size_fails_closed_on_a_non_integer_content_length(self):
        client = self._client(
            {
                "https://example.invalid/tasks/task-1": {
                    "HEAD": (200, b"", {"Content-Length": "not-a-number"}),
                }
            }
        )
        with self.assertRaises(m.MeasurementError):
            client.head_size("task-1")

    def test_head_size_fails_closed_on_an_error_status(self):
        client = self._client(
            {"https://example.invalid/tasks/task-1": {"HEAD": (500, b"", {})}}
        )
        with self.assertRaises(m.MeasurementError):
            client.head_size("task-1")

    def test_head_size_fails_closed_on_a_missing_route(self):
        client = self._client({})
        with self.assertRaises(m.MeasurementError):
            client.head_size("task-1")

    def test_ranking_orders_by_announced_size_largest_first(self):
        client = self._client(
            {
                "https://example.invalid/tasks/small": {
                    "HEAD": (200, b"", {"Content-Length": "10"}),
                },
                "https://example.invalid/tasks/big": {
                    "HEAD": (200, b"", {"Content-Length": "9000"}),
                },
                "https://example.invalid/tasks/mid": {
                    "HEAD": (200, b"", {"Content-Length": "500"}),
                },
            }
        )
        ranking, failures = m.head_ranking(client, ["small", "big", "mid"])
        self.assertEqual([task_id for task_id, _ in ranking], ["big", "mid", "small"])
        self.assertEqual([size for _, size in ranking], [9000, 500, 10])
        self.assertEqual(failures, [])

    def test_an_unrankable_task_is_reported_not_dropped_silently(self):
        client = self._client(
            {
                "https://example.invalid/tasks/big": {
                    "HEAD": (200, b"", {"Content-Length": "9000"}),
                },
                "https://example.invalid/tasks/broken": {"HEAD": (500, b"", {})},
            }
        )
        ranking, failures = m.head_ranking(client, ["big", "broken"])
        self.assertEqual([task_id for task_id, _ in ranking], ["big"])
        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0]["taskId"], "broken")


class HeadRankMainTests(unittest.TestCase):
    """`--rank-mode head` end to end, against a stubbed board."""

    BOARD = {"https://example.invalid/tasks": (200, b'{"data":[{"id":"small"},{"id":"big"}]}')}

    def _environment(self):
        environment = dict(os.environ)
        environment["TASKS_API_BASE_URL"] = "https://example.invalid"
        environment["ROWAN_TASKS_API_APPROVAL_TOKEN"] = "token"
        return environment

    def _stub_for(self, fake):
        class StubTasksApi(m.TasksApi):
            def __init__(
                self,
                base_url,
                token,
                timeout=60,
                min_ratio=m.MIN_RATIO,
                baseline_full=m.BASELINE_FULL_BYTES,
                baseline_compact=m.BASELINE_COMPACT_BYTES,
            ):
                self.base_url = base_url.rstrip("/")
                self.token = token
                self.timeout = timeout
                self.min_ratio = min_ratio
                self.baseline_full = baseline_full
                self.baseline_compact = baseline_compact
                self.opener = fake

        return StubTasksApi

    def _routes(self, announced="50000", measured="50000"):
        return {
            **self.BOARD,
            "https://example.invalid/tasks/big": {
                "HEAD": (200, b"", {"Content-Length": announced}),
                "GET": (200, b"x" * int(measured)),
            },
            "https://example.invalid/tasks/big/workflow-projection": (200, b"y" * 500),
            "https://example.invalid/tasks/small": {
                "HEAD": (200, b"", {"Content-Length": "10"}),
                "GET": (200, b"x" * 10),
            },
            "https://example.invalid/tasks/small/workflow-projection": (200, b"y" * 10),
        }

    def _run(self, fake, argv):
        with mock.patch.dict(os.environ, self._environment(), clear=True):
            with mock.patch.object(m, "TasksApi", self._stub_for(fake)):
                buffer = io.StringIO()
                with redirect_stdout(buffer):
                    status = m.main(argv)
        return status, json.loads(buffer.getvalue())

    def test_head_rank_mode_measures_the_busiest_task_only(self):
        fake = FakeOpener(self._routes())
        status, payload = self._run(
            fake, ["--rank-mode", "head", "--discover", "0", "--top", "1", "--json"]
        )
        self.assertEqual(status, 0)
        self.assertEqual(payload["rankMode"], "head")
        self.assertEqual(payload["rankedRows"], 2)
        self.assertEqual(payload["boardRows"], 2)
        self.assertEqual(len(payload["measurements"]), 1)
        self.assertEqual(payload["measurements"][0]["taskId"], "big")
        self.assertEqual(payload["measurements"][0]["fullBytes"], 50000)
        self.assertEqual(payload["errors"], [])
        self.assertEqual(payload["rankedFullBytesTotal"], 50010)
        self.assertEqual(
            payload["ranking"][0], {"taskId": "big", "fullBytes": 50000}
        )

    def test_head_rank_mode_does_not_pull_the_bodies_it_did_not_rank_first(self):
        fake = FakeOpener(self._routes())
        self._run(fake, ["--rank-mode", "head", "--discover", "0", "--top", "1", "--json"])
        pairs = list(zip(fake.paths, fake.methods))
        self.assertIn(("https://example.invalid/tasks/small", "HEAD"), pairs)
        self.assertNotIn(("https://example.invalid/tasks/small", "GET"), pairs)
        self.assertIn(("https://example.invalid/tasks/big", "GET"), pairs)

    def test_head_rank_mode_fails_closed_when_head_and_get_disagree(self):
        fake = FakeOpener(self._routes(announced="50000", measured="49999"))
        status, payload = self._run(
            fake, ["--rank-mode", "head", "--discover", "0", "--top", "1", "--json"]
        )
        self.assertEqual(status, 1)
        self.assertTrue(
            any("HEAD Content-Length" in error["error"] for error in payload["errors"]),
            payload["errors"],
        )

    def test_head_rank_mode_fails_closed_when_a_row_cannot_be_ranked(self):
        routes = self._routes()
        routes["https://example.invalid/tasks/small"] = {"HEAD": (500, b"", {})}
        fake = FakeOpener(routes)
        status, payload = self._run(
            fake, ["--rank-mode", "head", "--discover", "0", "--top", "1", "--json"]
        )
        self.assertEqual(status, 1)
        self.assertTrue(
            any(error["taskId"] == "small" for error in payload["errors"]),
            payload["errors"],
        )
        self.assertEqual(payload["rankedRows"], 1)

    def test_compact_all_measures_the_compact_route_for_every_ranked_row(self):
        fake = FakeOpener(self._routes())
        status, payload = self._run(
            fake,
            [
                "--rank-mode",
                "head",
                "--discover",
                "0",
                "--top",
                "1",
                "--compact-all",
                "--json",
            ],
        )
        self.assertEqual(status, 0)
        self.assertEqual(len(payload["compactAll"]), 2)
        self.assertEqual(payload["compactAllBytes"], 510)
        # The board-wide ratio is computable from the artefact's own output.
        self.assertAlmostEqual(payload["boardWideRatio"], 50010 / 510, places=4)

    def test_get_rank_mode_never_probes_with_head(self):
        fake = FakeOpener(self._routes())
        status, payload = self._run(
            fake, ["--discover", "0", "--top", "1", "--json"]
        )
        self.assertEqual(status, 0)
        self.assertNotIn("HEAD", fake.methods)
        self.assertEqual(payload["rankMode"], "get")

    def test_a_failing_compact_measurement_publishes_no_board_wide_ratio(self):
        """A ratio whose denominator drops a failed row is not published.

        The numerator sums every ranked row while the denominator would sum
        only the compact measurements that succeeded, so publishing it would
        overstate the ratio in exactly the run that failed.
        """
        routes = self._routes()
        routes["https://example.invalid/tasks/small/workflow-projection"] = (
            500,
            b"",
        )
        fake = FakeOpener(routes)
        status, payload = self._run(
            fake,
            [
                "--rank-mode",
                "head",
                "--discover",
                "0",
                "--top",
                "1",
                "--compact-all",
                "--json",
            ],
        )
        self.assertEqual(status, 1)
        self.assertIsNone(payload["boardWideRatio"])
        self.assertIn(
            "do not cover the ranked set",
            payload["boardWideRatioOmittedReason"],
        )
        self.assertEqual(payload["compactCoverage"]["compactErrors"], 1)
        self.assertEqual(payload["compactCoverage"]["compactRows"], 1)
        self.assertFalse(payload["compactCoverage"]["coversRankedSet"])

    def test_get_rank_mode_reports_the_ranking_it_measured(self):
        """A `get`-mode run ranked the whole board; its report says so."""
        fake = FakeOpener(self._routes())
        status, payload = self._run(
            fake, ["--discover", "0", "--top", "1", "--json"]
        )
        self.assertEqual(status, 0)
        self.assertEqual(payload["rankedRows"], 2)
        self.assertEqual(payload["rankedFullBytesTotal"], 50010)
        self.assertEqual(
            payload["ranking"],
            [
                {"taskId": "big", "fullBytes": 50000},
                {"taskId": "small", "fullBytes": 10},
            ],
        )
        self.assertIn("GET-measured", payload["rankingSource"])

    def test_the_board_wide_ratio_states_where_each_side_came_from(self):
        """The figure says which pass each side of the ratio came from."""
        fake = FakeOpener(self._routes())
        status, payload = self._run(
            fake,
            [
                "--rank-mode",
                "head",
                "--discover",
                "0",
                "--top",
                "1",
                "--compact-all",
                "--json",
            ],
        )
        self.assertEqual(status, 0)
        basis = payload["boardWideRatioBasis"]
        self.assertIn("HEAD", basis["numeratorSource"])
        self.assertEqual(basis["numeratorBytes"], 50010)
        self.assertEqual(basis["denominatorBytes"], 510)
        self.assertEqual(basis["inBandValidatedRows"], 1)
        self.assertIn("different passes", basis["note"])


class RecordedOutputDocTests(unittest.TestCase):
    """The recorded output must carry the numbers the run actually computed.

    Quinn's review of 2026-12-20T00:59:06Z found the recorded output shipping
    the *template* its generator never evaluated — ``{ok} of 387 do`` and
    ``{outlier[0]['ratio']:.2f}x`` — where the measured values belong. The
    paragraph is the one that BOUNDS the claim, so the claim's own limit read
    as source code.

    Two guards for that class of defect:

    1. nothing in the recorded output may look like an unrendered template
       expression;
    2. the boundary paragraph's numbers must equal the numbers the same file
       records elsewhere — the board-wide count, and the outlier's ratio
       recomputed from its own byte figures.

    A check that has only ever run against the fixed text cannot show that it
    detects the defect, so this class is also exercised against the pre-fix
    text in the PR's evidence.
    """

    DOC = (
        pathlib.Path(__file__).resolve().parents[5]
        / "docs"
        / "ops"
        / "tasks-compact-projection-size-measurement.md"
    )

    # A brace, a lowercase identifier, then anything that is not a brace:
    # matches {ok}, {outlier[0]['ratio']:.2f}, {x[0]}. A JSON object or a
    # shell brace expansion does not match — neither starts with an identifier.
    UNRENDERED = re.compile(r"\{[a-z_][a-z0-9_]*[^{}]*\}")

    def test_recorded_output_carries_no_unrendered_template_expression(self):
        text = self.DOC.read_text(encoding="utf-8")
        offenders = [
            (number, line)
            for number, line in enumerate(text.splitlines(), start=1)
            if self.UNRENDERED.search(line)
        ]
        self.assertEqual(
            offenders,
            [],
            "the recorded output ships an unevaluated template expression: "
            f"{offenders}",
        )

    def test_boundary_paragraph_agrees_with_the_numbers_the_doc_records(self):
        text = self.DOC.read_text(encoding="utf-8")

        board = re.search(
            r"Board-wide, \*\*(\d+) of (\d+)\*\* tasks clear 10x individually", text
        )
        self.assertIsNotNone(board, "the board-wide count is no longer recorded")
        ok_count, total = int(board.group(1)), int(board.group(2))

        outlier = re.search(
            r"([\d,]+) B full,\s*([\d,]+) B compact, \*\*(\d+\.\d+)x\*\*", text
        )
        self.assertIsNotNone(outlier, "the outlier row is no longer recorded")
        full = int(outlier.group(1).replace(",", ""))
        compact = int(outlier.group(2).replace(",", ""))
        ratio = float(outlier.group(3))
        self.assertAlmostEqual(
            full / compact,
            ratio,
            places=2,
            msg="the recorded outlier ratio is not its own byte figures",
        )

        start = text.index("**Not claimed:**")
        boundary = re.sub(r"\s+", " ", text[start : text.index("\n\n", start)])
        self.assertIn(f"only {ok_count} of {total} do", boundary)
        self.assertIn(f"sits at {ratio:.2f}x", boundary)


if __name__ == "__main__":
    unittest.main()
