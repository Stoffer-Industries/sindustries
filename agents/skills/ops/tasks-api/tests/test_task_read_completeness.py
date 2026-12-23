#!/usr/bin/env python3
"""Completeness of a filtered Tasks API read (task 1d2143a2).

The committed fixture asserts the COMPLETENESS RULE, never a live count:
25 distinct gate tasks served over 4 pages, where page 2 is SHORT while it
still reports ``hasNextPage: true``, and page 3 re-emits three rows from
page 2 (the gate-narrowing cursor's band). A reader that stops on a short
page loses the tail; a reader that does not de-duplicate counts the band
twice.

Run with:
  python3 -m unittest agents/skills/ops/tasks-api/tests/test_task_read_completeness.py
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

_HERE = os.path.dirname(os.path.abspath(__file__))
_SKILL_DIR = os.path.dirname(_HERE)
_SCRIPTS_DIR = os.path.join(_SKILL_DIR, "scripts")
for _p in (_SKILL_DIR, _SCRIPTS_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import pending_tech_design_approvals as scanner  # noqa: E402

# The maintained client is loaded by explicit path: the skill directory name
# contains a hyphen and `scripts/tasks_api_client.py` is a deprecated CLI
# forwarder that would shadow the maintained module.
_CLIENT_SPEC = importlib.util.spec_from_file_location(
    "tasks_api_client",
    os.path.join(_SKILL_DIR, "tasks_api_client.py"),
)
client = importlib.util.module_from_spec(_CLIENT_SPEC)
sys.modules[_CLIENT_SPEC.name] = client
_CLIENT_SPEC.loader.exec_module(client)

FIXTURE_PATH = os.path.join(_HERE, "fixtures", "gate_tasks_25.json")


def load_fixture() -> dict:
    with open(FIXTURE_PATH, encoding="utf-8") as fh:
        return json.load(fh)


def fixture_pages(fixture: dict) -> dict:
    """Map the cursor a request sends back to the page it must return.

    A page hands back the cursor that asks for the NEXT page.
    """
    pages = fixture["pages"]
    by_cursor = {None: pages[0]}
    for index, page in enumerate(pages[:-1]):
        by_cursor[page["page"]["nextCursor"]] = pages[index + 1]
    return by_cursor


def fixture_fetch(fixture: dict):
    """A transport seam that serves the fixture's pages."""
    by_cursor = fixture_pages(fixture)
    calls: list[dict] = []

    def fetch_page(query: dict) -> dict:
        calls.append(dict(query))
        page = by_cursor.get(query.get("cursor"))
        if page is None:
            raise AssertionError(f"unexpected cursor {query.get('cursor')!r}")
        return page

    fetch_page.calls = calls
    return fetch_page


class CompleteReadTest(unittest.TestCase):
    def setUp(self):
        self.fixture = load_fixture()
        self.fetch = fixture_fetch(self.fixture)

    def test_read_follows_the_cursor_past_a_short_page(self):
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            fetch_page=self.fetch,
        )
        # A short page is not a stop condition: the read continues to the end.
        self.assertEqual(result.pages_read, len(self.fixture["pages"]))
        self.assertTrue(result.exhausted)
        self.assertFalse(result.bounded)
        self.assertEqual(len(result.rows), self.fixture["distinctTaskCount"])
        self.assertEqual(
            [r["id"] for r in result.rows],
            [f"gate-task-{i:03d}" for i in range(self.fixture["distinctTaskCount"])],
        )

    def test_read_reports_its_unit_and_its_completeness(self):
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            fetch_page=self.fetch,
        )
        census = result.census()
        self.assertEqual(census["rowsRead"], self.fixture["rowsReadAcrossPages"])
        self.assertEqual(census["distinctTasks"], self.fixture["distinctTaskCount"])
        self.assertEqual(census["pagesRead"], len(self.fixture["pages"]))
        self.assertTrue(census["exhausted"])
        self.assertFalse(census["bounded"])
        # Rows read != distinct tasks: the server re-emitted a band.
        self.assertTrue(census["truncated"])
        self.assertIn("limit=10", census["filter"])

    def test_no_duplicate_ids_survive_the_paginator_boundary(self):
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            fetch_page=self.fetch,
        )
        ids = [r["id"] for r in result.rows]
        self.assertEqual(len(ids), len(set(ids)))

    def test_client_page_budget_makes_the_read_explicitly_partial(self):
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            max_pages=1,
            fetch_page=self.fetch,
        )
        self.assertFalse(result.exhausted)
        self.assertTrue(result.bounded)
        self.assertEqual(result.pages_read, 1)
        self.assertLess(len(result.rows), self.fixture["distinctTaskCount"])

    def test_has_next_page_without_a_cursor_is_partial_not_complete(self):
        def fetch_page(query):
            return {"data": [{"id": "a"}], "page": {"hasNextPage": True, "nextCursor": None}}

        result = client.list_tasks_complete(
            "http://tasks.test/api/v1", limit=10, fetch_page=fetch_page
        )
        self.assertFalse(result.exhausted)
        self.assertTrue(result.bounded)

    def test_status_filter_is_applied_client_side(self):
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            statuses=["open"],
            fetch_page=self.fetch,
        )
        self.assertEqual({r["status"] for r in result.rows}, {"open"})
        # The population that was READ is still reported in full, under its
        # own name. `distinct_tasks` describes the rows that were RETURNED.
        self.assertEqual(result.population_tasks, self.fixture["distinctTaskCount"])
        self.assertEqual(result.distinct_tasks, len(result.rows))
        # The filter is the SERVER filter: reproducible, and it does not
        # claim a status filter the server never applied.
        self.assertNotIn("status", result.filter)
        self.assertEqual(result.status_filter, "open")
        self.assertEqual(result.status_filter_applied, "client")


class ReconcilableCensusTest(unittest.TestCase):
    """The census must be reconcilable against a re-read (AC2).

    A reader has to be able to reproduce the population from the numbers:
    the filter has to be the filter the SERVER applied, every count has to
    name the population it describes, and a partial read must never look
    like a complete one.
    """

    def setUp(self):
        self.fixture = load_fixture()
        self.fetch = fixture_fetch(self.fixture)
        self.by_cursor = fixture_pages(self.fixture)

    def _conditional(self, base_url, path, headers=None, **kwargs):
        """Stand in for the client's conditional GET (status, body, cached)."""
        cursor = None
        if "cursor=" in path:
            cursor = path.split("cursor=", 1)[1].split("&", 1)[0]
        page = self.by_cursor.get(cursor)
        if page is None:
            raise AssertionError(f"unexpected cursor {cursor!r}")
        return 200, page, False

    def test_filter_is_the_server_query_and_reproduces_the_read(self):
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            include_archived=False,
            statuses=["open", "ready"],
            fetch_page=self.fetch,
        )
        # Exactly what went on the wire — no filter the server never saw.
        self.assertEqual(result.filter, "includeArchived=false&limit=10")
        # The status filter is reported separately, and says it was applied
        # to the rows AFTER the read.
        self.assertEqual(result.status_filter, "open,ready")
        self.assertEqual(result.status_filter_applied, "client")

    def test_counts_name_the_population_they_describe(self):
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            include_archived=False,
            statuses=["open"],
            fetch_page=self.fetch,
        )
        census = result.census()
        self.assertEqual(census["populationTasks"], self.fixture["distinctTaskCount"])
        self.assertEqual(census["returnedTasks"], len(result.rows))
        self.assertEqual(census["distinctTasks"], len(result.rows))

    def test_truncated_is_not_a_false_negative_when_the_filter_drops_rows(self):
        # Rows read == population tasks, so the old computation said "not
        # truncated" while the returned rows no longer matched what was read.
        page = {
            "data": [
                {"id": "a", "status": "open"},
                {"id": "b", "status": "done"},
            ],
            "page": {"hasNextPage": False, "nextCursor": None},
        }
        result = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            statuses=["open"],
            fetch_page=lambda query: page,
        )
        self.assertEqual(len(result.rows), 1)
        self.assertEqual(result.population_tasks, 2)
        self.assertEqual(result.returned_tasks, 1)
        self.assertTrue(result.truncated)

    def test_the_default_transport_sends_an_authorization_header(self):
        seen = {}

        def fake_conditional(base, path, headers=None, **kwargs):
            seen["headers"] = headers
            return 200, {"data": [], "page": {"hasNextPage": False, "nextCursor": None}}, False

        with patch.object(client, "resolve_default_token", return_value="test-token-abc"):
            with patch.object(client, "conditional_get_json", side_effect=fake_conditional):
                client.list_tasks_complete("http://tasks.test/api/v1", limit=10)
        self.assertEqual(seen["headers"].get("authorization"), "Bearer test-token-abc")

    def test_the_degraded_variant_returns_rows_and_says_it_was_partial(self):
        stderr = io.StringIO()
        with patch.object(client, "conditional_get_json", side_effect=self._conditional):
            with redirect_stderr(stderr):
                rows = client.list_tasks_degraded(
                    base_url="http://tasks.test/api/v1", limit=10, max_pages=1
                )
        self.assertTrue(rows)
        self.assertIn("PARTIAL", stderr.getvalue())


class FlippedListTasksTest(unittest.TestCase):
    """``list_tasks`` itself must be COMPLETE or LOUD (AC1 / AC2 / AC6).

    The library is not enough: the ~12 existing callers read through
    ``list_tasks``, so the read that returns a bare list has to follow the
    cursor to exhaustion, and it has to RAISE rather than hand back a
    partial population dressed as a complete one.
    """

    def setUp(self):
        self.fixture = load_fixture()
        self.by_cursor = fixture_pages(self.fixture)

    def _conditional(self, base_url, path, headers=None, **kwargs):
        """Stand in for the client's conditional GET (status, body, cached)."""
        cursor = None
        if "cursor=" in path:
            cursor = path.split("cursor=", 1)[1].split("&", 1)[0]
        page = self.by_cursor.get(cursor)
        if page is None:
            raise AssertionError(f"unexpected cursor {cursor!r}")
        return 200, page, False

    def _read(self, **kwargs):
        with patch.object(client, "conditional_get_json", side_effect=self._conditional):
            return client.list_tasks(base_url="http://tasks.test/api/v1", limit=10, **kwargs)

    def test_list_tasks_returns_the_whole_population_not_one_page(self):
        rows = self._read()
        ids = [r["id"] for r in rows]
        self.assertEqual(len(ids), self.fixture["distinctTaskCount"])
        self.assertEqual(len(set(ids)), len(ids))

    def test_list_tasks_never_answers_with_one_page(self):
        # The first page holds 10 rows and the population holds 25. A reader
        # that received 20 (or 10) rows believed the population was 20.
        rows = self._read()
        self.assertGreater(len(rows), 10)

    def test_list_tasks_raises_when_the_page_budget_is_hit(self):
        with patch.object(client, "conditional_get_json", side_effect=self._conditional):
            with self.assertRaises(client.TaskReadBudgetExceeded):
                client.list_tasks(
                    base_url="http://tasks.test/api/v1", limit=10, max_pages=1
                )

    def test_list_tasks_raises_when_the_cursor_stalls(self):
        stalled = {
            "data": [{"id": "a"}],
            "page": {"hasNextPage": True, "nextCursor": "same"},
        }
        with patch.object(
            client, "conditional_get_json", side_effect=lambda *a, **k: (200, stalled, False)
        ):
            with self.assertRaises(client.TaskReadBudgetExceeded):
                client.list_tasks(base_url="http://tasks.test/api/v1", limit=10)

    def test_one_budget_is_shared_across_the_status_fan_out(self):
        # Two statuses share ONE budget: the first status spends it, so the
        # read is PARTIAL and raises instead of answering with one status.
        with patch.object(client, "conditional_get_json", side_effect=self._conditional):
            with self.assertRaises(client.TaskReadBudgetExceeded):
                client.list_tasks(
                    base_url="http://tasks.test/api/v1",
                    limit=10,
                    status=["open", "doing"],
                    max_pages=1,
                )

    def test_census_read_reports_the_unit_and_the_completeness(self):
        with patch.object(client, "conditional_get_json", side_effect=self._conditional):
            read = client.list_tasks_with_census(
                base_url="http://tasks.test/api/v1", limit=10
            )
        census = read.census()
        self.assertEqual(census["rowsRead"], self.fixture["rowsReadAcrossPages"])
        self.assertEqual(census["distinctTasks"], self.fixture["distinctTaskCount"])
        self.assertEqual(census["pagesRead"], len(self.fixture["pages"]))
        self.assertTrue(census["exhausted"])
        self.assertFalse(census["bounded"])
        # Rows read != distinct tasks: the server re-emitted a band.
        self.assertTrue(census["truncated"])


class ScannerCensusTest(unittest.TestCase):
    def setUp(self):
        self.fixture = load_fixture()
        self.fetch = fixture_fetch(self.fixture)
        self.by_cursor = fixture_pages(self.fixture)

    def _run_scanner(self, extra_args=()):
        """Run the scanner with NO ambient base URL.

        The scanner reads ``$TASKS_API_BASE_URL`` when ``--base-url`` is not
        given. A test that relies on the ambient value passes locally and
        fails in CI (where the variable is unset), so the base URL is passed
        explicitly and the environment variable is blanked for the call.
        """
        argv = [
            "pending_tech_design_approvals.py",
            "--base-url",
            "http://tasks.test/api/v1",
            *extra_args,
        ]
        with patch.dict(os.environ, {scanner.DEFAULT_BASE_URL_ENV: ""}):
            with patch.object(sys, "argv", argv):
                buffer = io.StringIO()
                with redirect_stdout(buffer):
                    scanner.main()
        return buffer.getvalue()

    def _conditional(self, base_url, path, headers=None, **kwargs):
        """Stand in for the client's conditional GET (status, body, cached)."""
        cursor = None
        if "cursor=" in path:
            cursor = path.split("cursor=", 1)[1].split("&", 1)[0]
        page = self.by_cursor.get(cursor)
        if page is None:
            raise AssertionError(f"unexpected cursor {cursor!r}")
        return 200, page, False

    def test_scanner_read_de_duplicates_and_reports_the_census(self):
        with patch.object(
            scanner.tasks_api_client, "conditional_get_json", side_effect=self._conditional
        ):
            read = scanner.read_tasks("http://tasks.test/api/v1", [])
        ids = [t["id"] for t in read.rows]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(len(ids), self.fixture["distinctTaskCount"])
        census = read.census()
        self.assertEqual(census["rowsRead"], self.fixture["rowsReadAcrossPages"])
        self.assertEqual(census["distinctTasks"], self.fixture["distinctTaskCount"])
        self.assertTrue(census["exhausted"])

    def test_scanner_backwards_compatible_list_view_is_deduplicated(self):
        with patch.object(
            scanner.tasks_api_client, "conditional_get_json", side_effect=self._conditional
        ):
            rows = scanner.list_tasks("http://tasks.test/api/v1", [])
        ids = [t["id"] for t in rows]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(len(ids), self.fixture["distinctTaskCount"])

    def test_census_line_prints_rows_distinct_pages_and_exhausted(self):
        read = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            fetch_page=self.fetch,
        )
        task = {"id": "gate-task-000", "status": "open", "title": "Fixture gate task 000"}
        with patch.object(scanner, "read_tasks", return_value=read), patch.object(
            scanner, "fetch_task_for_approvals", return_value=task
        ), patch.object(scanner, "needs_tech_design_review", return_value=False):
            out = self._run_scanner()
        self.assertIn("rows read", out)
        self.assertIn("distinct tasks", out)
        self.assertIn("pages", out)
        self.assertIn("exhausted", out)
        self.assertIn(str(self.fixture["rowsReadAcrossPages"]), out)
        self.assertIn(str(self.fixture["distinctTaskCount"]), out)

    def test_census_line_says_the_status_filter_was_applied_client_side(self):
        read = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            statuses=["open"],
            fetch_page=self.fetch,
        )
        task = {"id": "gate-task-000", "status": "open", "title": "Fixture gate task 000"}
        with patch.object(scanner, "read_tasks", return_value=read), patch.object(
            scanner, "fetch_task_for_approvals", return_value=task
        ), patch.object(scanner, "needs_tech_design_review", return_value=False):
            out = self._run_scanner()
        self.assertIn("population tasks", out)
        self.assertIn("status filter applied client-side: open", out)

    def test_json_output_carries_the_census(self):
        read = client.list_tasks_complete(
            "http://tasks.test/api/v1",
            limit=10,
            fetch_page=self.fetch,
        )
        with patch.object(scanner, "read_tasks", return_value=read), patch.object(
            scanner, "fetch_task_for_approvals", return_value={}
        ), patch.object(scanner, "needs_tech_design_review", return_value=False):
            out = self._run_scanner(extra_args=["--json"])
        payload = json.loads(out)
        self.assertIn("census", payload)
        self.assertEqual(
            payload["census"]["distinctTasks"], self.fixture["distinctTaskCount"]
        )
        self.assertTrue(payload["census"]["exhausted"])


if __name__ == "__main__":
    unittest.main()
