"""Contract tests for the bounded transient-read retry.

The Tasks API runs on a single Fly Machine, and `flyctl secrets set` — which
the production deploy workflow runs on every deploy — replaces that Machine.
While it is restarting, the Fly edge answers every read with HTTP 502. That
is what failed the Task Lobsters on 2026-12-30 (cron
`3c2fa067-73a6-4c2d-a23b-71c78f3418c3`): 9 of 94 tasks answered 502 and the
content Lobster wrote a 0-byte capture because its discovery read never
returned a body.

These tests pin the contract:

- a transient 502/503/504 is retried, and the read eventually succeeds;
- a 4xx is NOT retried (it is deterministic);
- a write is NOT retried (it is not idempotent);
- the retry budget is bounded;
- a sustained outage fails fast instead of spending a minute per task.
"""

import importlib.util
import json
import pathlib
import socket
import threading
import time
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer

MODULE_PATH = pathlib.Path(__file__).parents[1] / "tasks_api_client.py"
SPEC = importlib.util.spec_from_file_location("tasks_api_client", MODULE_PATH)
tasks_api_client = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(tasks_api_client)


class _StubHandler(BaseHTTPRequestHandler):
    """A stub Tasks API that fails the first N reads with a given status."""

    fail_status = 502
    failures_remaining = 0
    seen = 0

    def do_GET(self):  # noqa: N802 - http.server's naming
        type(self).seen += 1
        if type(self).failures_remaining > 0:
            type(self).failures_remaining -= 1
            body = b""
            self.send_response(type(self).fail_status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        body = json.dumps({"data": [{"id": "task-1"}]}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", 'W/"stub-etag"')
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # noqa: N802 - http.server's naming
        type(self).seen += 1
        if type(self).failures_remaining > 0:
            type(self).failures_remaining -= 1
            self.send_response(type(self).fail_status)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = b'{"data":{"id":"task-1"}}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):  # keep the test output quiet
        return


class _StubServer:
    """A stub Tasks API on a loopback port."""

    def __init__(self, fail_status=502, failures=0):
        _StubHandler.fail_status = fail_status
        _StubHandler.failures_remaining = failures
        _StubHandler.seen = 0
        self.httpd = HTTPServer(("127.0.0.1", 0), _StubHandler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return f"http://127.0.0.1:{self.httpd.server_port}/api/v1"

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    @staticmethod
    def seen():
        return _StubHandler.seen


class TransientRetryTest(unittest.TestCase):
    def setUp(self):
        tasks_api_client._transient_exhausted = 0

    def _fast_budget(self):
        """Shrink the budget so the bounded-retry tests run in milliseconds."""
        self._saved = (
            tasks_api_client.RETRY_BUDGET_SECONDS,
            tasks_api_client.RETRY_DELAYS_SECONDS,
        )
        # Generous enough that even a slow runner completes two attempts
        # inside the budget (so the "it retried" assertions hold), and small
        # enough that the whole suite stays quick.
        tasks_api_client.RETRY_BUDGET_SECONDS = 0.5
        tasks_api_client.RETRY_DELAYS_SECONDS = (0.05, 0.05, 0.05)
        self.addCleanup(self._restore_budget)

    def _restore_budget(self):
        (
            tasks_api_client.RETRY_BUDGET_SECONDS,
            tasks_api_client.RETRY_DELAYS_SECONDS,
        ) = self._saved

    # -- the contract -----------------------------------------------------

    def test_a_transient_502_is_retried_until_the_read_succeeds(self):
        with _StubServer(fail_status=502, failures=2) as base:
            status, body, from_cache = tasks_api_client.conditional_get_json(
                base, "/tasks?limit=5", {}, fresh=True
            )
        self.assertEqual(status, 200)
        self.assertFalse(from_cache)
        self.assertEqual(body["data"][0]["id"], "task-1")
        self.assertEqual(
            _StubServer.seen(),
            3,
            "the read must be attempted once per failure plus one success",
        )

    def test_a_transient_503_is_retried(self):
        with _StubServer(fail_status=503, failures=1) as base:
            status, _body, _from_cache = tasks_api_client.conditional_get_json(
                base, "/tasks?limit=5", {}, fresh=True
            )
        self.assertEqual(status, 200)

    def test_a_client_error_is_not_retried(self):
        with _StubServer(fail_status=401, failures=5) as base:
            with self.assertRaises(urllib.error.HTTPError) as caught:
                tasks_api_client.conditional_get_json(base, "/tasks?limit=5", {}, fresh=True)
        self.assertEqual(caught.exception.code, 401)
        self.assertEqual(
            _StubServer.seen(),
            1,
            "a 401 is deterministic and must not be retried",
        )

    def test_a_rate_limit_is_not_retried(self):
        with _StubServer(fail_status=429, failures=5) as base:
            with self.assertRaises(urllib.error.HTTPError) as caught:
                tasks_api_client.conditional_get_json(base, "/tasks?limit=5", {}, fresh=True)
        self.assertEqual(caught.exception.code, 429)
        self.assertEqual(
            _StubServer.seen(),
            1,
            "a 429 must not be retried: retrying amplifies the pressure",
        )

    def test_a_write_is_not_retried(self):
        with _StubServer(fail_status=502, failures=5) as base:
            with self.assertRaises(urllib.error.HTTPError) as caught:
                tasks_api_client.api_request(
                    "POST", base, "/tasks", {"note": "hello"}
                )
        self.assertEqual(caught.exception.code, 502)
        self.assertEqual(
            _StubServer.seen(),
            1,
            "a write is not idempotent and must not be retried",
        )

    def test_the_retry_budget_is_bounded(self):
        # The budget bounds the WALL TIME, not the attempt count. The attempt
        # count varies with how fast the machine answers (a slow runner does
        # fewer attempts in the same budget), so asserting a fixed count here
        # is a flaky assertion — it failed in CI at exactly 20 attempts on a
        # slower runner than the one it was written on.
        self._fast_budget()
        started = time.monotonic()
        with _StubServer(fail_status=502, failures=999) as base:
            with self.assertRaises(urllib.error.HTTPError):
                tasks_api_client.conditional_get_json(base, "/tasks?limit=5", {}, fresh=True)
        elapsed = time.monotonic() - started
        self.assertGreater(
            _StubServer.seen(),
            1,
            "the read must have been retried",
        )
        self.assertLess(
            elapsed,
            2.0,
            f"the retry budget must bound the wall time, got {elapsed:.2f}s",
        )

    def test_a_sustained_outage_fails_fast(self):
        self._fast_budget()
        with _StubServer(fail_status=502, failures=999) as base:
            for _ in range(tasks_api_client.CONSECUTIVE_EXHAUSTED_LIMIT):
                with self.assertRaises(urllib.error.HTTPError):
                    tasks_api_client.conditional_get_json(
                        base, "/tasks?limit=5", {}, fresh=True
                    )
            attempts_before = _StubServer.seen()
            with self.assertRaises(Exception) as caught:
                tasks_api_client.conditional_get_json(base, "/tasks?limit=5", {}, fresh=True)
        # After the limit the client still PROBES exactly once - that probe is
        # what lets it notice a recovered API and reset the counter - and then
        # fails fast instead of spending another full retry budget.
        self.assertEqual(
            _StubServer.seen() - attempts_before,
            1,
            "a read after the limit must probe exactly once, then fail fast",
        )
        self.assertIn("failing fast", str(caught.exception))

    def test_a_successful_read_resets_the_failure_counter(self):
        self._fast_budget()
        with _StubServer(fail_status=502, failures=999) as base:
            with self.assertRaises(urllib.error.HTTPError):
                tasks_api_client.conditional_get_json(base, "/tasks?limit=5", {}, fresh=True)
            self.assertEqual(tasks_api_client._transient_exhausted, 1)
        with _StubServer(fail_status=502, failures=0) as base:
            status, _body, _from_cache = tasks_api_client.conditional_get_json(
                base, "/tasks?limit=5", {}, fresh=True
            )
        self.assertEqual(status, 200)
        self.assertEqual(tasks_api_client._transient_exhausted, 0)

    def test_the_counter_resets_after_the_limit_once_the_api_recovers(self):
        # The regression this pins: the fast-fail limit was checked BEFORE the
        # first attempt, so once the counter reached the limit no request was
        # ever made again and the reset inside the attempt loop became
        # unreachable. The client stayed permanently blind to a recovered API
        # and reported a stale "unreachable" reason forever -- which is exactly
        # the long-outage case the fast-fail exists for, and the case where the
        # content Lobster still writes its 0-byte capture.
        #
        # The limit must therefore be enforced AFTER an attempt fails: every
        # read still probes once, so a recovered API is detected and the
        # counter resets. The Rust half (api_retry.rs::with_transient_retry)
        # makes the same check in the same place.
        self._fast_budget()
        with _StubServer(fail_status=502, failures=999) as base:
            for _ in range(tasks_api_client.CONSECUTIVE_EXHAUSTED_LIMIT):
                with self.assertRaises(urllib.error.HTTPError):
                    tasks_api_client.conditional_get_json(
                        base, "/tasks?limit=5", {}, fresh=True
                    )
        self.assertEqual(
            tasks_api_client._transient_exhausted,
            tasks_api_client.CONSECUTIVE_EXHAUSTED_LIMIT,
        )

        # The API is back: the next read MUST probe, succeed and reset.
        with _StubServer(fail_status=502, failures=0) as base:
            status, _body, _from_cache = tasks_api_client.conditional_get_json(
                base, "/tasks?limit=5", {}, fresh=True
            )
        self.assertEqual(status, 200)
        self.assertEqual(tasks_api_client._transient_exhausted, 0)

    def test_a_body_read_timeout_is_retried(self):
        # urllib wraps a CONNECT timeout in URLError, but a timeout raised
        # while reading the response BODY escapes as socket.timeout (an
        # OSError) because urllib's error wrapping covers the request phase
        # only. Both are the same class of event as a dropped connection.
        self.assertTrue(
            tasks_api_client._is_transient_exception(socket.timeout("read timed out"))
        )
        self.assertTrue(tasks_api_client._is_transient_exception(TimeoutError()))
        self.assertTrue(
            tasks_api_client._is_transient_exception(urllib.error.URLError("connect"))
        )
        self.assertFalse(
            tasks_api_client._is_transient_exception(ValueError("not transient"))
        )


class RetryContractConstantsTest(unittest.TestCase):
    """The constants themselves are part of the contract."""

    def test_the_budget_covers_the_measured_restart_window(self):
        total = sum(tasks_api_client.RETRY_DELAYS_SECONDS)
        self.assertGreaterEqual(
            total,
            60,
            "the retry sleeps must cover a Machine restart",
        )
        self.assertLessEqual(
            total,
            120,
            "the retry sleeps must not hold a sweep for minutes",
        )

    def test_only_gateway_statuses_are_retried(self):
        self.assertEqual(
            set(tasks_api_client.TRANSIENT_STATUSES),
            {502, 503, 504},
        )

    def test_the_budget_is_a_positive_number_of_seconds(self):
        self.assertGreater(tasks_api_client.RETRY_BUDGET_SECONDS, 0)
        self.assertGreaterEqual(tasks_api_client.CONSECUTIVE_EXHAUSTED_LIMIT, 1)


if __name__ == "__main__":
    unittest.main()
