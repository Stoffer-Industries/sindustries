"""Tests for agents.lib.tasks_api_auth.

Run from the repo root::

    python3 -m unittest agents.lib.test_tasks_api_auth -v

Regression intent: three scripts carried their own ``urllib`` implementation
against the Tasks API and sent no ``Authorization`` header. The API is
Clerk-gated, so every one of them answered 401 AUTH_REQUIRED instead of
returning data - most visibly the feature-task Lobster, which could not list
a single feature or code task. These tests pin both halves of the fix: the
resolution order of the shared helper, and the fact that each call site
actually sends the bearer token.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from agents.lib import tasks_api_auth

TEST_TOKEN = "test-bearer-token-do-not-use"


def _load_module(relative_path: str, module_name: str):
    """Import a script by path so the test does not depend on sys.path setup."""
    path = _REPO_ROOT / relative_path
    spec = importlib.util.spec_from_file_location(module_name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _RecordingHandler(BaseHTTPRequestHandler):
    """Records the Authorization header of the last request."""

    seen: list[str | None] = []

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        type(self).seen.append(self.headers.get("Authorization"))
        body = json.dumps({"data": []}).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:  # silence the default stderr log
        return


class ResolveTokenTests(unittest.TestCase):
    def test_agent_scoped_token_wins(self):
        with mock.patch.dict(os.environ, {
            "QUINN_TASKS_API_APPROVAL_TOKEN": "quinn-token",
            "TASKS_API_APPROVAL_TOKEN": "generic-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token("quinn"), "quinn-token"
            )

    def test_generic_token_used_without_agent(self):
        with mock.patch.dict(os.environ, {
            "TASKS_API_APPROVAL_TOKEN": "generic-token",
        }, clear=False):
            with mock.patch.dict(os.environ, {"QUINN_TASKS_API_APPROVAL_TOKEN": ""}):
                self.assertEqual(
                    tasks_api_auth.resolve_tasks_api_token(), "generic-token"
                )

    def test_extra_env_keys_are_last_resort(self):
        with mock.patch.dict(os.environ, {
            "TASKS_API_APPROVAL_TOKEN": "",
            "QUINN_TASKS_API_APPROVAL_TOKEN": "quinn-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(
                    extra_env_keys=("QUINN_TASKS_API_APPROVAL_TOKEN",)
                ),
                "quinn-token",
            )

    def test_dotenv_fallback_when_env_is_empty(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("TASKS_API_APPROVAL_TOKEN=from-dotenv\n")
            fh.write('# comment line\n')
            fh.write('QUOTED="quoted-value"\n')
            dotenv = Path(fh.name)
        try:
            with mock.patch.dict(os.environ, {
                "TASKS_API_APPROVAL_TOKEN": "",
                "QUINN_TASKS_API_APPROVAL_TOKEN": "",
            }, clear=False):
                self.assertEqual(
                    tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                    "from-dotenv",
                )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_env_wins_over_dotenv(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("TASKS_API_APPROVAL_TOKEN=from-dotenv\n")
            dotenv = Path(fh.name)
        try:
            with mock.patch.dict(os.environ, {
                "TASKS_API_APPROVAL_TOKEN": "from-env",
            }, clear=False):
                self.assertEqual(
                    tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                    "from-env",
                )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_quoted_dotenv_value_is_unwrapped(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write('TASKS_API_APPROVAL_TOKEN="quoted-value"\n')
            dotenv = Path(fh.name)
        try:
            with mock.patch.dict(os.environ, {
                "TASKS_API_APPROVAL_TOKEN": "",
                "QUINN_TASKS_API_APPROVAL_TOKEN": "",
            }, clear=False):
                self.assertEqual(
                    tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                    "quoted-value",
                )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_no_token_returns_empty_string(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("SOMETHING_ELSE=1\n")
            dotenv = Path(fh.name)
        try:
            with mock.patch.dict(os.environ, {
                "TASKS_API_APPROVAL_TOKEN": "",
                "QUINN_TASKS_API_APPROVAL_TOKEN": "",
                "ROWAN_TASKS_API_APPROVAL_TOKEN": "",
                "LOX_TASKS_API_APPROVAL_TOKEN": "",
                "ASH_TASKS_API_APPROVAL_TOKEN": "",
                "IVY_TASKS_API_APPROVAL_TOKEN": "",
            }, clear=False):
                self.assertEqual(
                    tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv), ""
                )
        finally:
            dotenv.unlink(missing_ok=True)


class AuthHeadersTests(unittest.TestCase):
    def test_header_present_with_token(self):
        with mock.patch.dict(os.environ, {
            "TASKS_API_APPROVAL_TOKEN": TEST_TOKEN,
        }, clear=False):
            headers = tasks_api_auth.auth_headers()
        self.assertEqual(headers["Authorization"], f"Bearer {TEST_TOKEN}")

    def test_header_absent_without_token(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("UNRELATED=1\n")
            dotenv = Path(fh.name)
        try:
            with mock.patch.dict(os.environ, {
                "TASKS_API_APPROVAL_TOKEN": "",
                "QUINN_TASKS_API_APPROVAL_TOKEN": "",
            }, clear=False):
                headers = tasks_api_auth.auth_headers(dotenv_path=dotenv)
            # No empty "Bearer " value - that would 401 exactly the same way.
            self.assertNotIn("Authorization", headers)
        finally:
            dotenv.unlink(missing_ok=True)


class CallSiteSendsAuthTests(unittest.TestCase):
    """Each patched call site must actually send the bearer token."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _RecordingHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        host, port = cls.server.server_address
        cls.base_url = f"http://{host}:{port}/api/v1"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self) -> None:
        _RecordingHandler.seen = []
        self.env = mock.patch.dict(os.environ, {
            "TASKS_API_APPROVAL_TOKEN": TEST_TOKEN,
            "QUINN_TASKS_API_APPROVAL_TOKEN": TEST_TOKEN,
        }, clear=False)
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()

    def test_feature_task_api_get_sends_bearer(self):
        module = _load_module(
            "agents/workflows/feature-task/run.py", "lox_test_feature_task_run"
        )
        module.api_get(self.base_url, "/tasks")
        self.assertEqual(_RecordingHandler.seen, [f"Bearer {TEST_TOKEN}"])

    def test_pending_tech_design_api_request_sends_bearer(self):
        module = _load_module(
            "agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py",
            "lox_test_pending_tech_design",
        )
        module.api_request("GET", self.base_url, "/tasks")
        self.assertEqual(_RecordingHandler.seen, [f"Bearer {TEST_TOKEN}"])

    def test_tasks_analytics_fetch_sends_bearer(self):
        module = _load_module(
            "agents/skills/ops/tasks-analytics/scripts/_common.py",
            "lox_test_tasks_analytics_common",
        )
        module.fetch("/tasks", self.base_url)
        self.assertEqual(_RecordingHandler.seen, [f"Bearer {TEST_TOKEN}"])


if __name__ == "__main__":
    unittest.main()
