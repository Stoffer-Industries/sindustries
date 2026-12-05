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

Review corrections these tests also pin (PR #1138 review):

  * a generic ``TASKS_API_APPROVAL_TOKEN`` in the environment must not outrank
    a per-agent credential that only exists in ``~/.openclaw/.env``;
  * the running agent is auto-detected, so a script inside one agent runtime
    does not silently borrow another agent identity.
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

#: Every credential and agent-detection variable the helper can read. Each
#: test starts from a clean slate so one case cannot leak into the next.
_CREDENTIAL_ENV_VARS = (
    "OPENCLAW_AGENT_ID",
    "AGENT_ID",
    "CODEX_HOME",
    "TASKS_API_APPROVAL_TOKEN",
    "QUINN_TASKS_API_APPROVAL_TOKEN",
    "ROWAN_TASKS_API_APPROVAL_TOKEN",
    "ASH_TASKS_API_APPROVAL_TOKEN",
    "IVY_TASKS_API_APPROVAL_TOKEN",
    "LOX_TASKS_API_APPROVAL_TOKEN",
    "VARA_TASKS_API_APPROVAL_TOKEN",
    "FEATURE_TASK_LOBSTER_TOKEN",
    "QUINN_TASKS_API_APPROVAL_TOKEN",
)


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


class _CleanEnv(unittest.TestCase):
    """Base class that clears every credential variable before each test."""

    def setUp(self) -> None:
        self._patcher = mock.patch.dict(os.environ, {}, clear=False)
        self._patcher.start()
        for name in _CREDENTIAL_ENV_VARS:
            os.environ.pop(name, None)

    def tearDown(self) -> None:
        self._patcher.stop()


class ResolveTokenTests(_CleanEnv):
    def test_agent_scoped_token_wins_over_generic(self):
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
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(), "generic-token"
            )

    def test_generic_in_env_does_not_outrank_per_agent_in_dotenv(self):
        """The generic credential must never outrank a more specific one."""
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("ROWAN_TASKS_API_APPROVAL_TOKEN=rowan-token" + chr(10))
            dotenv = Path(fh.name)
        try:
            with mock.patch.dict(os.environ, {
                "TASKS_API_APPROVAL_TOKEN": "generic-token",
            }, clear=False):
                self.assertEqual(
                    tasks_api_auth.resolve_tasks_api_token(
                        "rowan", dotenv_path=dotenv
                    ),
                    "rowan-token",
                )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_service_credential_takes_priority(self):
        """A caller-named service credential is the one to act as."""
        with mock.patch.dict(os.environ, {
            "FEATURE_TASK_LOBSTER_TOKEN": "lobster-token",
            "TASKS_API_APPROVAL_TOKEN": "generic-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(
                    "quinn",
                    extra_env_keys=("FEATURE_TASK_LOBSTER_TOKEN",),
                ),
                "lobster-token",
            )

    def test_dotenv_fallback_when_env_is_empty(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("TASKS_API_APPROVAL_TOKEN=from-dotenv" + chr(10))
            fh.write("# comment line" + chr(10))
            dotenv = Path(fh.name)
        try:
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                "from-dotenv",
            )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_env_wins_over_dotenv_for_the_same_key(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("TASKS_API_APPROVAL_TOKEN=from-dotenv" + chr(10))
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
            fh.write("TASKS_API_APPROVAL_TOKEN=" + chr(34) + "quoted-value" + chr(34) + chr(10))
            dotenv = Path(fh.name)
        try:
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                "quoted-value",
            )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_export_prefix_is_recognised(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("export TASKS_API_APPROVAL_TOKEN=exported" + chr(10))
            dotenv = Path(fh.name)
        try:
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                "exported",
            )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_trailing_comment_is_stripped(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("TASKS_API_APPROVAL_TOKEN=value # trailing comment" + chr(10))
            dotenv = Path(fh.name)
        try:
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                "value",
            )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_hash_inside_a_value_is_kept(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("TASKS_API_APPROVAL_TOKEN=pa#ss" + chr(10))
            dotenv = Path(fh.name)
        try:
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv),
                "pa#ss",
            )
        finally:
            dotenv.unlink(missing_ok=True)

    def test_no_token_returns_empty_string(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("SOMETHING_ELSE=1" + chr(10))
            dotenv = Path(fh.name)
        try:
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(dotenv_path=dotenv), ""
            )
        finally:
            dotenv.unlink(missing_ok=True)


class AgentResolutionTests(_CleanEnv):
    def test_openclaw_agent_id_is_used(self):
        with mock.patch.dict(os.environ, {
            "OPENCLAW_AGENT_ID": "rowan",
            "ROWAN_TASKS_API_APPROVAL_TOKEN": "rowan-token",
            "TASKS_API_APPROVAL_TOKEN": "generic-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(), "rowan-token"
            )

    def test_legacy_agent_id_is_used(self):
        with mock.patch.dict(os.environ, {
            "AGENT_ID": "ivy",
            "IVY_TASKS_API_APPROVAL_TOKEN": "ivy-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(), "ivy-token"
            )

    def test_codex_home_identifies_the_agent(self):
        codex_home = str(Path.home() / ".openclaw" / "agents" / "ash" / "agent" / "codex-home")
        with mock.patch.dict(os.environ, {
            "CODEX_HOME": codex_home,
            "ASH_TASKS_API_APPROVAL_TOKEN": "ash-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(), "ash-token"
            )

    def test_unsupported_agent_id_is_ignored(self):
        """An arbitrary environment value must not select a credential."""
        with mock.patch.dict(os.environ, {
            "OPENCLAW_AGENT_ID": "not-an-agent",
            "TASKS_API_APPROVAL_TOKEN": "generic-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token(), "generic-token"
            )

    def test_explicit_agent_id_overrides_detection(self):
        with mock.patch.dict(os.environ, {
            "OPENCLAW_AGENT_ID": "rowan",
            "QUINN_TASKS_API_APPROVAL_TOKEN": "quinn-token",
            "ROWAN_TASKS_API_APPROVAL_TOKEN": "rowan-token",
        }, clear=False):
            self.assertEqual(
                tasks_api_auth.resolve_tasks_api_token("quinn"), "quinn-token"
            )


class AuthHeadersTests(_CleanEnv):
    def test_header_present_with_token(self):
        with mock.patch.dict(os.environ, {
            "TASKS_API_APPROVAL_TOKEN": TEST_TOKEN,
        }, clear=False):
            headers = tasks_api_auth.auth_headers()
        self.assertEqual(headers["Authorization"], f"Bearer {TEST_TOKEN}")

    def test_header_absent_without_token(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("UNRELATED=1" + chr(10))
            dotenv = Path(fh.name)
        try:
            headers = tasks_api_auth.auth_headers(dotenv_path=dotenv)
            # No empty "Bearer " value - that would 401 exactly the same way.
            self.assertNotIn("Authorization", headers)
        finally:
            dotenv.unlink(missing_ok=True)


class CallSiteSendsAuthTests(_CleanEnv):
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
        super().setUp()
        _RecordingHandler.seen = []
        self.env = mock.patch.dict(os.environ, {
            "TASKS_API_APPROVAL_TOKEN": TEST_TOKEN,
            "QUINN_TASKS_API_APPROVAL_TOKEN": TEST_TOKEN,
        }, clear=False)
        self.env.start()
        # Isolate from the real ~/.openclaw/.env: a call site that names an
        # extra_env_keys credential (e.g. FEATURE_TASK_LOBSTER_TOKEN) checks
        # dotenv for that exact key before falling back to the per-agent or
        # generic token, so a real value configured on this machine would
        # otherwise leak into the assertion below instead of TEST_TOKEN.
        self.dotenv = mock.patch.object(
            tasks_api_auth, "DOTENV_PATH", Path("/nonexistent-test-dotenv.env")
        )
        self.dotenv.start()

    def tearDown(self) -> None:
        self.dotenv.stop()
        self.env.stop()
        super().tearDown()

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
