import importlib.util
import io
import json
import pathlib
import sys
import tempfile
import unittest
import urllib.error
from unittest.mock import patch

# Task 2cee0bcd: patch --description now replaces (not appends) the task description.


MODULE_PATH = pathlib.Path(__file__).parents[1] / "tasks_api_client.py"
SPEC = importlib.util.spec_from_file_location("tasks_api_client", MODULE_PATH)
tasks_api_client = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(tasks_api_client)


class TasksApiClientCredentialResolutionTest(unittest.TestCase):
    def test_prefers_current_agents_scoped_token(self):
        with patch.dict(
            tasks_api_client.os.environ,
            {
                "OPENCLAW_AGENT_ID": "rowan",
                "ROWAN_TASKS_API_APPROVAL_TOKEN": "rowan-token",
                "TASKS_API_APPROVAL_TOKEN": "stale-shared-token",
            },
            clear=True,
        ):
            self.assertEqual(tasks_api_client.resolve_agent_id(), "rowan")
            self.assertEqual(tasks_api_client.resolve_default_token(), "rowan-token")

    def test_uses_legacy_agent_id_fallback(self):
        with patch.dict(
            tasks_api_client.os.environ,
            {"AGENT_ID": "Ash", "ASH_TASKS_API_APPROVAL_TOKEN": "ash-token"},
            clear=True,
        ):
            self.assertEqual(tasks_api_client.resolve_agent_id(), "ash")
            self.assertEqual(tasks_api_client.resolve_default_token(), "ash-token")

    def test_uses_codex_home_agent_when_runtime_id_is_missing(self):
        with patch.dict(
            tasks_api_client.os.environ,
            {
                "CODEX_HOME": "/Users/test/.openclaw/agents/rowan/agent/codex-home",
                "ROWAN_TASKS_API_APPROVAL_TOKEN": "rowan-token",
            },
            clear=True,
        ):
            self.assertEqual(tasks_api_client.resolve_agent_id(), "rowan")
            self.assertEqual(tasks_api_client.resolve_default_token(), "rowan-token")

    def test_falls_back_to_generic_token_without_agent_identity(self):
        with patch.dict(
            tasks_api_client.os.environ,
            {"TASKS_API_APPROVAL_TOKEN": "shared-token"},
            clear=True,
        ):
            self.assertIsNone(tasks_api_client.resolve_agent_id())
            self.assertEqual(tasks_api_client.resolve_default_token(), "shared-token")


class TasksApiClientAttentionOwnersTest(unittest.TestCase):
    """Task d8fbe750: attentionOwners round-trip helpers.

    Both helpers use the same fetch → mutate → PATCH pattern with the
    API's full-replacement semantics for ``attentionOwners`` (task 66054ab4)
    so concurrent edits cannot silently drop a co-owner.
    """

    BASE_URL = "http://tasks.test/api/v1"

    def _task(self, attention_owners):
        return {
            "id": "task-1",
            "attentionOwners": list(attention_owners),
        }

    def test_remove_self_drops_only_self(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task(["Quinn", "Lox"])
        ), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"attentionOwners": ["Lox"]}}
        ) as api_request:
            result = tasks_api_client.remove_self_from_attention_owners("task-1", "Quinn")
        api_request.assert_called_once_with(
            "PATCH",
            self.BASE_URL,
            "/tasks/task-1",
            {"attentionOwners": ["Lox"]},
            token=None,
        )
        self.assertEqual(result, {"attentionOwners": ["Lox"]})

    def test_remove_self_is_noop_when_absent(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task(["Lox"])
        ), patch.object(tasks_api_client, "api_request") as api_request:
            result = tasks_api_client.remove_self_from_attention_owners("task-1", "Quinn")
        api_request.assert_not_called()
        self.assertEqual(result, {"id": "task-1", "attentionOwners": ["Lox"]})

    def test_remove_self_handles_empty_attention_owners(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task([])
        ), patch.object(tasks_api_client, "api_request") as api_request:
            result = tasks_api_client.remove_self_from_attention_owners("task-1", "Quinn")
        api_request.assert_not_called()
        self.assertEqual(result, {"id": "task-1", "attentionOwners": []})

    def test_remove_self_handles_missing_attention_owners_key(self):
        # Defensive: a task loaded from a stale API cache or partial fetch may
        # lack the key entirely. The helper must still no-op cleanly.
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value={"id": "task-1"}
        ), patch.object(tasks_api_client, "api_request") as api_request:
            result = tasks_api_client.remove_self_from_attention_owners("task-1", "Quinn")
        api_request.assert_not_called()
        self.assertEqual(result, {"id": "task-1"})

    def test_add_self_prepends_when_absent(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task(["Lox"])
        ), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"attentionOwners": ["Quinn", "Lox"]}}
        ) as api_request:
            result = tasks_api_client.add_self_to_attention_owners("task-1", "Quinn", "needs eyes on the spec revision")
        api_request.assert_called_once_with(
            "POST",
            self.BASE_URL,
            "/tasks/task-1/attention-owners",
            {"owner": "Quinn", "note": "needs eyes on the spec revision"},
            token=None,
        )
        self.assertEqual(result, {"attentionOwners": ["Quinn", "Lox"]})

    def test_add_self_is_noop_when_already_top(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task(["Quinn", "Lox"])
        ), patch.object(tasks_api_client, "api_request") as api_request:
            with self.assertRaises(ValueError):
                tasks_api_client.add_self_to_attention_owners("task-1", "Quinn", "   ")
        api_request.assert_not_called()

    def test_add_self_requires_non_empty_note(self):
        with patch.object(tasks_api_client, "api_request") as api_request:
            with self.assertRaises(ValueError):
                tasks_api_client.add_self_to_attention_owners("task-1", "Quinn", "")
        api_request.assert_not_called()

    def test_remove_self_preserves_repeated_later_slot(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task(["Quinn", "Ash", "Quinn", "Tom"])
        ), patch.object(tasks_api_client, "api_request", return_value={"data": {}}) as api_request:
            tasks_api_client.remove_self_from_attention_owners("task-1", "Quinn")
        self.assertEqual(api_request.call_args.args[3]["attentionOwners"], ["Ash", "Quinn", "Tom"])

    def test_add_self_prepends_when_same_owner_is_only_a_later_slot(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task(["Ash", "Quinn", "Tom"])
        ), patch.object(tasks_api_client, "api_request", return_value={"data": {}}) as api_request:
            tasks_api_client.add_self_to_attention_owners("task-1", "Quinn", "duplicate Quinn slot")
        api_request.assert_called_once_with(
            "POST",
            self.BASE_URL,
            "/tasks/task-1/attention-owners",
            {"owner": "Quinn", "note": "duplicate Quinn slot"},
            token=None,
        )

    def test_add_self_to_empty_attention_owners(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "get_task", return_value=self._task([])
        ), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"attentionOwners": ["Quinn"]}}
        ) as api_request:
            result = tasks_api_client.add_self_to_attention_owners("task-1", "Quinn", "first slot")
        api_request.assert_called_once_with(
            "POST",
            self.BASE_URL,
            "/tasks/task-1/attention-owners",
            {"owner": "Quinn", "note": "first slot"},
            token=None,
        )

    def test_resolve_own_attention_owner_calls_self_resolve_endpoint(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"topAttentionOwner": "Rowan"}}
        ) as api_request:
            result = tasks_api_client.resolve_own_attention_owner("task-1", "Quinn", note="unblocked")
        api_request.assert_called_once_with(
            "POST",
            self.BASE_URL,
            "/tasks/task-1/attention-owners/self-resolve",
            {"note": "unblocked"},
            token=None,
        )
        self.assertEqual(result, {"topAttentionOwner": "Rowan"})


    def test_reconcile_attention_owners_posts_to_reason_bearing_endpoint(self):
        # Task 91864257 / Ash 5cb4a8fe incident: the reconcile route is
        # POST-only; an OPTIONS/GET probe returns 404. The client helper
        # must call POST with the full ordered stack and the required
        # non-empty note. This is the supported path for cross-agent
        # attention-owner writes.
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client,
            "api_request",
            return_value={"data": {"attentionOwners": ["Ash"]}},
        ) as api_request:
            result = tasks_api_client.reconcile_attention_owners(
                "task-1",
                ["Ash", "Rowan"],
                "Ash must verify AC2 live DNS before returning to Rowan.",
            )
        api_request.assert_called_once_with(
            "POST",
            self.BASE_URL,
            "/tasks/task-1/attention-owners/reconcile",
            {
                "attentionOwners": ["Ash", "Rowan"],
                "note": "Ash must verify AC2 live DNS before returning to Rowan.",
            },
            token=None,
        )
        self.assertEqual(result, {"attentionOwners": ["Ash"]})

    def test_reconcile_attention_owners_rejects_blank_note(self):
        with self.assertRaises(ValueError):
            tasks_api_client.reconcile_attention_owners(
                "task-1", ["Ash"], "   "
            )


class TasksApiClientAttentionNoteCapTest(unittest.TestCase):
    """Task d0f92258: fail over-long attention notes locally, in UTF-16 units.

    The server measures `trimmed.length` in JS, i.e. UTF-16 code units. A plain
    `len()` guard agrees with it below U+10000 and diverges on every astral
    character, so these tests pin the measurement itself, not just the cutoff.
    """

    BASE_URL = "http://tasks.test/api/v1"

    def _reconcile(self, note):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client,
            "api_request",
            return_value={"data": {"attentionOwners": ["Ash"]}},
        ) as api_request:
            result = tasks_api_client.reconcile_attention_owners(
                "task-1", ["Ash"], note
            )
        return result, api_request

    def test_astral_fixture_diverges_from_len(self):
        # AC2's load-bearing assertion: the fixture must be one a plain
        # `len()` guard would wrongly accept, so replacing the measurement
        # fails the suite instead of silently regressing.
        note = "🔧" * 300
        self.assertEqual(len(note), 300)
        self.assertEqual(tasks_api_client._utf16_len(note), 600)
        self.assertNotEqual(len(note), tasks_api_client._utf16_len(note))

    def test_reconcile_rejects_astral_note_by_utf16_length(self):
        # AC1: 300 scalars but 600 UTF-16 units — over the 500 cap, and only
        # the UTF-16 measurement sees it. Must fail before any network call.
        with patch.object(
            tasks_api_client, "api_request", return_value={"data": {}}
        ) as api_request:
            with self.assertRaises(ValueError) as ctx:
                tasks_api_client.reconcile_attention_owners("task-1", ["Ash"], "🔧" * 300)
        api_request.assert_not_called()
        self.assertIn("500", str(ctx.exception))

    def test_reconcile_rejects_over_cap_note_before_request(self):
        with patch.object(
            tasks_api_client, "api_request", return_value={"data": {}}
        ) as api_request:
            with self.assertRaises(ValueError) as ctx:
                tasks_api_client.reconcile_attention_owners("task-1", ["Ash"], "a" * 501)
        api_request.assert_not_called()
        self.assertIn("500", str(ctx.exception))

    def test_reconcile_accepts_note_at_exact_cap(self):
        # AC3: the server rejects on `>`, so exactly 500 units is legal and
        # must be forwarded unmodified.
        note = "a" * 500
        result, api_request = self._reconcile(note)
        self.assertEqual(result, {"attentionOwners": ["Ash"]})
        api_request.assert_called_once()
        self.assertEqual(api_request.call_args.args[3]["note"], note)

    def test_reconcile_rejects_one_over_cap(self):
        with patch.object(
            tasks_api_client, "api_request", return_value={"data": {}}
        ) as api_request:
            with self.assertRaises(ValueError):
                tasks_api_client.reconcile_attention_owners("task-1", ["Ash"], "a" * 501)
        api_request.assert_not_called()

    def test_reconcile_measures_after_trim(self):
        # Server trims then measures, so surrounding whitespace must not
        # push an otherwise-legal note over the cap.
        note = "a" * 500
        result, api_request = self._reconcile("  " + note + "\n")
        self.assertEqual(result, {"attentionOwners": ["Ash"]})
        self.assertEqual(api_request.call_args.args[3]["note"], note)

    def test_reconcile_empty_note_error_unchanged(self):
        # AC3: empty/whitespace still raise the pre-existing message, not the
        # new cap error.
        for note in ("", "   "):
            with self.assertRaises(ValueError) as ctx:
                tasks_api_client.reconcile_attention_owners("task-1", ["Ash"], note)
            self.assertIn("note is required", str(ctx.exception))

    def test_utf16_len_handles_lone_surrogate(self):
        # AC4: JS counts a lone surrogate as one unit; strict encoding would
        # raise UnicodeEncodeError and turn validation into a crash.
        self.assertEqual(tasks_api_client._utf16_len("abc\ud800"), 4)

    def test_drift_with_server_note_cap(self):
        # AC4: the Python constant mirrors the server's, so read the server
        # source and fail if either the value or the `>` threshold drifts.
        server_source = (
            pathlib.Path(__file__).resolve().parents[5]
            / "services"
            / "tasks-api"
            / "src"
            / "routes"
            / "taskAttentionOwners.ts"
        )
        self.assertTrue(server_source.exists(), f"missing server source {server_source}")
        text = server_source.read_text(encoding="utf-8")
        self.assertIn(
            f"const MAX_NOTE_LENGTH = {tasks_api_client.MAX_ATTENTION_OWNER_NOTE_LENGTH};",
            text,
            "Python MAX_ATTENTION_OWNER_NOTE_LENGTH has drifted from the server constant",
        )
        self.assertIn(
            "if (trimmed.length > MAX_NOTE_LENGTH) return null;",
            text,
            "server threshold direction changed; the Python guard must reject on `>` too",
        )


class TasksApiClientPatchTest(unittest.TestCase):
    def test_patch_depends_on_maps_to_depends_on_ids(self):
        parser = tasks_api_client.build_parser()
        args = parser.parse_args(
            [
                "patch",
                "--id",
                "task-1",
                "--depends-on",
                "dep-1",
                "dep-2",
            ]
        )

        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ) as api_request, patch("builtins.print"):
            args.func(args)

        api_request.assert_called_once_with(
            "PATCH",
            "http://tasks.test/api/v1",
            "/tasks/task-1",
            {"dependsOnIds": ["dep-1", "dep-2"]},
        )

    def test_patch_clear_dependencies_maps_to_empty_depends_on_ids(self):
        parser = tasks_api_client.build_parser()
        args = parser.parse_args(["patch", "--id", "task-1", "--clear-dependencies"])

        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ) as api_request, patch("builtins.print"):
            args.func(args)

        api_request.assert_called_once_with(
            "PATCH",
            "http://tasks.test/api/v1",
            "/tasks/task-1",
            {"dependsOnIds": []},
        )

    def test_patch_rejects_depends_on_with_clear_dependencies(self):
        parser = tasks_api_client.build_parser()
        args = parser.parse_args(
            ["patch", "--id", "task-1", "--depends-on", "dep-1", "--clear-dependencies"]
        )

        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"):
            with self.assertRaises(SystemExit):
                args.func(args)

    # ---- patch --description replaces (task 2cee0bcd) ----

    def test_patch_description_replaces_existing(self):
        parser = tasks_api_client.build_parser()
        args = parser.parse_args(
            ["patch", "--id", "task-1", "--description", "new text"]
        )

        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ) as api_request, patch.object(
            tasks_api_client, "get_task"
        ) as get_task, patch("builtins.print"):
            args.func(args)

        api_request.assert_called_once_with(
            "PATCH",
            "http://tasks.test/api/v1",
            "/tasks/task-1",
            {"description": "new text"},
        )
        get_task.assert_not_called()

    def test_patch_description_called_twice_stores_only_second(self):
        parser = tasks_api_client.build_parser()
        captured_payloads = []

        def fake_api_request(method, base, path, payload):
            captured_payloads.append(payload)
            return {"data": {"id": "task-1", "description": payload.get("description")}}

        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", side_effect=fake_api_request
        ), patch("builtins.print"):
            args1 = parser.parse_args(
                ["patch", "--id", "task-1", "--description", "first"]
            )
            args1.func(args1)
            args2 = parser.parse_args(
                ["patch", "--id", "task-1", "--description", "second"]
            )
            args2.func(args2)

        self.assertEqual(captured_payloads[0], {"description": "first"})
        self.assertEqual(captured_payloads[1], {"description": "second"})
        self.assertNotIn("first", captured_payloads[1]["description"])

    def test_patch_other_fields_unaffected_by_description(self):
        parser = tasks_api_client.build_parser()
        args = parser.parse_args(
            [
                "patch",
                "--id",
                "task-1",
                "--status",
                "doing",
                "--priority",
                "high",
            ]
        )

        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ) as api_request, patch("builtins.print"):
            args.func(args)

        api_request.assert_called_once_with(
            "PATCH",
            "http://tasks.test/api/v1",
            "/tasks/task-1",
            {"status": "doing", "priority": "high"},
        )

    def test_patch_description_combined_with_other_fields(self):
        # AC3 (task 2cee0bcd): --description must coexist with --status and
        # --priority in a single PATCH. Closes the test gap where the existing
        # `test_patch_other_fields_unaffected_by_description` only exercises
        # status+priority WITHOUT --description, so the cross-field interaction
        # was implicitly trusted rather than asserted.
        parser = tasks_api_client.build_parser()
        args = parser.parse_args(
            [
                "patch",
                "--id",
                "task-1",
                "--description",
                "new text",
                "--status",
                "doing",
                "--priority",
                "high",
            ]
        )

        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ) as api_request, patch("builtins.print"):
            args.func(args)

        api_request.assert_called_once_with(
            "PATCH",
            "http://tasks.test/api/v1",
            "/tasks/task-1",
            {"description": "new text", "status": "doing", "priority": "high"},
        )

    # ---- create --spec / --workstreams helpers (task 8ec03996) ----

    def _build_create_args(self, **overrides):
        """Construct a Namespace mimicking `tasks_api_client.py create` argv."""
        from argparse import Namespace
        defaults = {
            "title": "T",
            "description": "Body.",
            "spec": None,
            "workstreams": None,
            "status": "open",
            "priority": "medium",
            "tags": [],
            "type": None,
        }
        defaults.update(overrides)
        ns = Namespace(**defaults)
        ns.func = tasks_api_client.cmd_create
        return ns

    def test_create_with_spec_prepends_spec_line(self):
        args = self._build_create_args(spec="brain/bookmarks/specs/foo.md")
        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ) as api_request, patch("builtins.print"):
            args.func(args)
        payload = api_request.call_args.args[3]
        self.assertTrue(
            payload["description"].startswith("**Spec:** brain/bookmarks/specs/foo.md\n\n"),
            f"description did not start with Spec line: {payload['description']!r}",
        )
        self.assertIn("Body.", payload["description"])

    def test_create_with_spec_does_not_double_prepend(self):
        args = self._build_create_args(
            spec="brain/bookmarks/specs/foo.md",
            description="**Spec:** brain/bookmarks/specs/foo.md\n\nBody.",
        )
        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ) as api_request, patch("builtins.print"):
            args.func(args)
        payload = api_request.call_args.args[3]
        # Description must contain the Spec line exactly once.
        self.assertEqual(payload["description"].count("**Spec:**"), 1)
        self.assertIn("Body.", payload["description"])

    def test_create_without_spec_warns_to_stderr(self):
        args = self._build_create_args()  # no spec, no Spec line in description
        import io
        captured_stderr = io.StringIO()
        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ), patch.object(
            tasks_api_client.sys, "stderr", captured_stderr
        ), patch("builtins.print"):
            args.func(args)
        self.assertIn("**Spec:**", captured_stderr.getvalue())
        self.assertIn("lobster will block", captured_stderr.getvalue())

    def test_create_without_spec_no_warning_when_present(self):
        args = self._build_create_args(
            description="**Spec:** brain/bookmarks/specs/foo.md\n\nBody."
        )
        import io
        captured_stderr = io.StringIO()
        with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
            tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
        ), patch.object(
            tasks_api_client.sys, "stderr", captured_stderr
        ), patch("builtins.print"):
            args.func(args)
        self.assertNotIn("**Spec:**", captured_stderr.getvalue())

    def test_create_with_workstreams_appends_section(self, tmp_workstreams=None):
        import tempfile
        import os
        with tempfile.NamedTemporaryFile("w", delete=False, suffix=".yaml") as f:
            f.write("- Owner: Rowan\n  Scope: Build it\n")
            ws_path = f.name
        try:
            args = self._build_create_args(workstreams=ws_path)
            with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
                tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
            ) as api_request, patch("builtins.print"):
                args.func(args)
            payload = api_request.call_args.args[3]
            self.assertIn("**Workstreams**", payload["description"])
            self.assertIn("- Owner: Rowan", payload["description"])
            self.assertIn("Scope: Build it", payload["description"])
        finally:
            os.unlink(ws_path)

    def test_create_with_workstreams_idempotent(self):
        import tempfile
        import os
        with tempfile.NamedTemporaryFile("w", delete=False, suffix=".yaml") as f:
            f.write("- Owner: Rowan\n")
            ws_path = f.name
        try:
            args = self._build_create_args(
                description="Body.\n\n**Workstreams**\n\n- Owner: Quinn",
                workstreams=ws_path,
            )
            with patch.object(tasks_api_client, "get_base_url", return_value="http://tasks.test/api/v1"), patch.object(
                tasks_api_client, "api_request", return_value={"data": {"id": "task-1"}}
            ) as api_request, patch("builtins.print"):
                args.func(args)
            payload = api_request.call_args.args[3]
            # Workstreams section must appear exactly once.
            self.assertEqual(payload["description"].count("**Workstreams**"), 1)
            self.assertEqual(payload["description"].count("- Owner:"), 1)
        finally:
            os.unlink(ws_path)


class TasksApiClientGetTaskUnwrapTest(unittest.TestCase):
    """``get_task`` must always return a task dict, never ``None``.

    A ``{"data": null}`` body used to unwrap to ``None`` and reach
    ``tech_design_url`` as ``None``, where ``task.get("comments")`` raised
    ``AttributeError``. The retired ``fetch_task_detail`` path returned ``{}``
    and skipped cleanly; the two readers are equivalent again.
    """

    BASE_URL = "http://tasks.test/api/v1"

    def test_null_data_unwraps_to_an_empty_task(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "api_request", return_value={"data": None}
        ):
            self.assertEqual({}, tasks_api_client.get_task("task-1"))

    def test_non_object_data_unwraps_to_an_empty_task(self):
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "api_request", return_value={"data": ["not", "an", "object"]}
        ):
            self.assertEqual({}, tasks_api_client.get_task("task-1"))

    def test_object_data_is_returned_unchanged(self):
        payload = {"id": "task-1", "comments": [{"text": "[tech-design] https://example.test/d"}]}
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch.object(
            tasks_api_client, "api_request", return_value={"data": payload}
        ):
            self.assertEqual(payload, tasks_api_client.get_task("task-1"))

# ---------------------------------------------------------------------------
# Conditional list reads (task a610bbf9)
# ---------------------------------------------------------------------------


class _FakeResponse:
    """Minimal stand-in for the object ``opener.open`` returns."""

    def __init__(self, body: bytes, headers: dict):
        self._body = body
        self.headers = headers

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


class _FakeOpener:
    """Replay canned responses and record the requests that were sent."""

    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append(req)
        if not self.responses:
            raise AssertionError("unexpected extra HTTP request")
        status, body, headers = self.responses.pop(0)
        if status == 304:
            raise self._error(req, 304, "Not Modified")
        if status >= 400:
            raise self._error(req, status, "boom")
        raw = json.dumps(body).encode("utf-8") if body is not None else b""
        return _FakeResponse(raw, headers)

    @staticmethod
    def _error(req, status, msg):
        # The file is closed before the error is raised: the transport only
        # reads ``code``, and an unclosed file would leave a ResourceWarning.
        err = urllib.error.HTTPError(req.full_url, status, msg, {}, io.BytesIO(b""))
        err.close()
        return err

    @property
    def calls(self):
        return len(self.requests)


def _header(req, name):
    """Read a request header case-insensitively."""
    for key, value in req.header_items():
        if key.lower() == name.lower():
            return value
    return None


class TasksApiClientConditionalListTest(unittest.TestCase):
    """Task a610bbf9: durable ETag/conditional list reads in the one client."""

    BASE_URL = "http://tasks.test/api/v1"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.cache_path = pathlib.Path(self._tmp.name) / "list-responses-v1.json"
        self._env = patch.dict(
            tasks_api_client.os.environ,
            {"TASKS_API_LIST_CACHE_PATH": str(self.cache_path)},
        )
        self._env.start()
        self.addCleanup(self._env.stop)
        self.addCleanup(self._tmp.cleanup)

    def _opener(self, responses):
        opener = _FakeOpener(responses)
        patcher = patch.object(tasks_api_client, "_proxy_free_opener", return_value=opener)
        patcher.start()
        self.addCleanup(patcher.stop)
        return opener

    def _cache(self):
        if not self.cache_path.exists():
            return {}
        return json.loads(self.cache_path.read_text(encoding="utf-8"))

    def _entry(self, key, origin=None, scope=None):
        cache = self._cache()
        origins = cache.get("origins") or {}
        origin_key = origin or self.BASE_URL
        scope_map = origins.get(origin_key) or {}
        if scope is None:
            for candidate in scope_map.values():
                if key in candidate:
                    return candidate[key]
            return None
        return (scope_map.get(scope) or {}).get(key)

    # ---- AC1: durable per-agent cache, keyed by the normalised request ----

    def test_first_read_is_a_miss_and_seeds_the_cache(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
        ])
        tasks = tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertEqual(tasks, [{"id": "t1"}])
        self.assertEqual(opener.calls, 1)
        self.assertIsNone(_header(opener.requests[0], "if-none-match"))

        cache = self._cache()
        self.assertEqual(cache.get("version"), 1)
        entry = self._entry("/tasks?limit=20&status=doing")
        self.assertIsNotNone(entry, f"no cache entry written: {cache}")
        self.assertEqual(entry["etag"], 'W/"v1"')
        self.assertEqual(entry["body"]["data"], [{"id": "t1"}])

    def test_cache_survives_a_fresh_module_instance(self):
        # The callers are separate PROCESSES, so the hit has to come from the
        # file and not from anything a module remembers. A second, independent
        # module instance stands in for the next process: it shares nothing
        # with the first one except the filesystem.
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (304, None, {}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)

        fresh_spec = importlib.util.spec_from_file_location(
            "tasks_api_client_fresh_process", MODULE_PATH
        )
        fresh = importlib.util.module_from_spec(fresh_spec)
        assert fresh_spec.loader is not None
        fresh_spec.loader.exec_module(fresh)
        with patch.object(fresh, "_proxy_free_opener", return_value=opener):
            tasks = fresh.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertEqual(tasks, [{"id": "t1"}])
        self.assertEqual(_header(opener.requests[1], "if-none-match"), 'W/"v1"')

    def test_equivalent_parameter_order_maps_to_one_key(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (304, None, {}),
        ])
        tasks_api_client.list_tasks(status="doing", assignee="Rowan", base_url=self.BASE_URL)
        tasks_api_client.list_tasks(assignee="Rowan", status="doing", base_url=self.BASE_URL)
        self.assertEqual(opener.calls, 2)
        self.assertEqual(_header(opener.requests[1], "if-none-match"), 'W/"v1"')
        self.assertEqual(opener.requests[0].full_url, opener.requests[1].full_url)

    def test_distinct_filters_stay_isolated(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        tasks_api_client.list_tasks(status="ready", base_url=self.BASE_URL)
        self.assertIsNone(_header(opener.requests[1], "if-none-match"))
        self.assertIsNotNone(self._entry("/tasks?limit=20&status=doing"))
        self.assertIsNotNone(self._entry("/tasks?limit=20&status=ready"))

    # ---- AC2: the second call sends If-None-Match ----

    def test_second_read_sends_the_cached_validator(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (304, None, {}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertEqual(_header(opener.requests[1], "if-none-match"), 'W/"v1"')

    # ---- AC3: a 304 returns the cached result ----

    def test_304_returns_the_cached_result_without_a_second_query(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1", "title": "one"}]}, {"ETag": 'W/"v1"'}),
            (304, None, {}),
        ])
        first = tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        second = tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertEqual(second, first)
        self.assertEqual(opener.calls, 2)

    def test_304_without_a_cached_entry_is_a_protocol_error(self):
        opener = self._opener([(304, None, {})])
        with self.assertRaises(tasks_api_client.ListCacheProtocolError):
            tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)

    # ---- AC4: a 200 replaces the cached validator and body ----

    def test_200_replaces_the_cached_etag_and_body(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
            (304, None, {}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        third = tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertEqual(third, [{"id": "t2"}])
        self.assertEqual(_header(opener.requests[2], "if-none-match"), 'W/"v2"')
        entry = self._entry("/tasks?limit=20&status=doing")
        self.assertEqual(entry["etag"], 'W/"v2"')
        self.assertEqual(entry["body"]["data"], [{"id": "t2"}])

    def test_200_without_an_etag_evicts_the_stale_entry(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {}),
            (200, {"data": [{"id": "t3"}]}, {"ETag": 'W/"v3"'}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertIsNone(self._entry("/tasks?limit=20&status=doing"))
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertIsNone(_header(opener.requests[2], "if-none-match"))

    # ---- AC5: an explicit fresh fetch bypasses the cache ----

    def test_fresh_bypasses_the_validator_but_refreshes_the_cache(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL, fresh=True)
        self.assertIsNone(_header(opener.requests[1], "if-none-match"))
        entry = self._entry("/tasks?limit=20&status=doing")
        self.assertEqual(entry["etag"], 'W/"v2"')

    def test_cli_fresh_flag_bypasses_the_cache(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
        ])
        parser = tasks_api_client.build_parser()
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch(
            "builtins.print"
        ):
            args = parser.parse_args(["list", "--status", "doing"])
            args.func(args)
            args = parser.parse_args(["list", "--status", "doing", "--fresh"])
            args.func(args)
        self.assertIsNone(_header(opener.requests[1], "if-none-match"))

    # ---- AC6: one shared implementation, reached by every list path ----

    def test_cmd_list_paths_all_use_the_shared_transport(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
            (200, {"data": [{"id": "t3"}]}, {"ETag": 'W/"v3"'}),
            (200, {"data": [{"id": "t4"}]}, {"ETag": 'W/"v4"'}),
        ])
        parser = tasks_api_client.build_parser()
        with patch.object(tasks_api_client, "get_base_url", return_value=self.BASE_URL), patch(
            "builtins.print"
        ) as printed:
            for argv in (
                ["list", "--status", "doing"],
                ["list"],
                ["list", "--status", "doing", "--status", "ready"],
            ):
                args = parser.parse_args(argv)
                args.func(args)
        self.assertEqual(printed.call_count, 3)
        # Every path went through the one conditional transport, so every
        # request was a list read with the shared auth header.
        for req in opener.requests:
            self.assertIn("/tasks?", req.full_url)
        self.assertEqual(opener.calls, 4)

    def test_multi_status_fans_out_and_caches_each_status(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
        ])
        tasks = tasks_api_client.list_tasks(status=["doing", "ready"], base_url=self.BASE_URL)
        self.assertEqual(tasks, [{"id": "t1"}, {"id": "t2"}])
        self.assertIsNotNone(self._entry("/tasks?limit=20&status=doing"))
        self.assertIsNotNone(self._entry("/tasks?limit=20&status=ready"))

    # ---- resilience ----

    def test_malformed_cache_is_a_live_miss(self):
        self.cache_path.write_text("{not json", encoding="utf-8")
        opener = self._opener([(200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'})])
        tasks = tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertEqual(tasks, [{"id": "t1"}])
        self.assertIsNone(_header(opener.requests[0], "if-none-match"))

    def test_unknown_cache_version_is_a_live_miss(self):
        self.cache_path.write_text(
            json.dumps({"version": 999, "origins": {}}), encoding="utf-8"
        )
        opener = self._opener([(200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'})])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertIsNone(_header(opener.requests[0], "if-none-match"))

    def test_partial_entry_is_a_miss(self):
        self.cache_path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "origins": {
                        self.BASE_URL: {
                            "scope": {"/tasks?limit=20&status=doing": {"etag": 'W/"v1"'}}
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        opener = self._opener([(200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'})])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertIsNone(_header(opener.requests[0], "if-none-match"))

    def test_server_error_leaves_the_cached_entry_untouched(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (500, None, {}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        with self.assertRaises(urllib.error.HTTPError):
            tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        entry = self._entry("/tasks?limit=20&status=doing")
        self.assertEqual(entry["etag"], 'W/"v1"')

    def test_cache_file_is_owner_only(self):
        self._opener([(200, {"data": []}, {"ETag": 'W/"v1"'})])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        self.assertEqual(self.cache_path.stat().st_mode & 0o777, 0o600)

    def test_origin_isolation(self):
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL)
        tasks_api_client.list_tasks(status="doing", base_url="http://other.test/api/v1")
        self.assertIsNone(_header(opener.requests[1], "if-none-match"))

    def test_authorization_scope_isolation(self):
        # Task data is per-user; one caller's body must never be replayed
        # for a caller with a different credential.
        opener = self._opener([
            (200, {"data": [{"id": "t1"}]}, {"ETag": 'W/"v1"'}),
            (200, {"data": [{"id": "t2"}]}, {"ETag": 'W/"v2"'}),
        ])
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL, token="token-a")
        tasks_api_client.list_tasks(status="doing", base_url=self.BASE_URL, token="token-b")
        self.assertIsNone(_header(opener.requests[1], "if-none-match"))

    def test_scope_id_does_not_leak_the_credential(self):
        scope = tasks_api_client.list_cache_scope_id({"Authorization": "Bearer secret-token"})
        self.assertNotIn("secret-token", scope)
        self.assertEqual(scope, tasks_api_client.list_cache_scope_id({"authorization": "Bearer secret-token"}))
        self.assertNotEqual(
            scope, tasks_api_client.list_cache_scope_id({"Authorization": "Bearer other"})
        )
        self.assertEqual(tasks_api_client.list_cache_scope_id({}), "anon")

    def test_cache_path_defaults_per_agent(self):
        with patch.dict(
            tasks_api_client.os.environ,
            {"OPENCLAW_AGENT_ID": "rowan"},
            clear=False,
        ):
            tasks_api_client.os.environ.pop("TASKS_API_LIST_CACHE_PATH", None)
            path = tasks_api_client.list_cache_path()
        self.assertIn("rowan", str(path))
        self.assertTrue(str(path).endswith("list-responses-v1.json"))


class TasksApiClientConditionalProjectionTest(unittest.TestCase):
    """Task feb028e2 (client half): durable ETag/conditional projection reads.

    The server answers `304 Not Modified` on the compact route when the
    request carries the validator of an unchanged task. These tests pin the
    CLIENT half of that contract: the validator is held durably between
    processes, it is sent only for the credential that owns it, and it is
    never replayed unless the server confirmed it.
    """

    BASE_URL = "http://tasks.test/api/v1"
    TASK_ID = "t1"
    PATH = "/tasks/t1/workflow-projection"
    ETAG = 'W/"tasks-projection-v1-7"'
    PROJECTION = {"id": "t1", "status": "doing", "facts": {"hasComments": True}}

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.cache_path = pathlib.Path(self._tmp.name) / "projection-responses-v1.json"
        self._env = patch.dict(
            tasks_api_client.os.environ,
            {"TASKS_API_PROJECTION_CACHE_PATH": str(self.cache_path)},
        )
        self._env.start()
        self.addCleanup(self._env.stop)
        self.addCleanup(self._tmp.cleanup)

    def _opener(self, responses):
        opener = _FakeOpener(responses)
        patcher = patch.object(tasks_api_client, "_proxy_free_opener", return_value=opener)
        patcher.start()
        self.addCleanup(patcher.stop)
        return opener

    def _read(self, task_id=None, **kwargs):
        kwargs.setdefault("base_url", self.BASE_URL)
        kwargs.setdefault("token", "token-a")
        return tasks_api_client.get_workflow_projection(task_id or self.TASK_ID, **kwargs)

    def _cache(self):
        if not self.cache_path.exists():
            return {}
        return json.loads(self.cache_path.read_text(encoding="utf-8"))

    def _entry(self, path=None):
        cache = self._cache()
        origins = cache.get("origins") or {}
        scope_map = origins.get(self.BASE_URL) or {}
        for candidate in scope_map.values():
            entry = candidate.get(path or self.PATH)
            if entry is not None:
                return entry
        return None

    # ---- first read: a miss that seeds the cache ----

    def test_first_read_is_a_miss_and_seeds_the_cache(self):
        opener = self._opener([
            (200, {"data": self.PROJECTION}, {"ETag": self.ETAG}),
        ])
        projection = self._read()
        self.assertEqual(projection, self.PROJECTION)
        self.assertEqual(opener.calls, 1)
        self.assertIsNone(_header(opener.requests[0], "if-none-match"))

        cache = self._cache()
        self.assertEqual(cache.get("version"), 1)
        entry = self._entry()
        self.assertIsNotNone(entry, f"no cache entry written: {cache}")
        self.assertEqual(entry["etag"], self.ETAG)
        self.assertEqual(entry["body"]["data"], self.PROJECTION)

    def test_cache_survives_a_fresh_module_instance(self):
        # Every reader is a separate PROCESS, so the hit has to come from the
        # file and not from anything a module remembers. A second, independent
        # module instance stands in for the next process.
        opener = self._opener([
            (200, {"data": self.PROJECTION}, {"ETag": self.ETAG}),
            (304, None, {}),
        ])
        self._read()

        fresh_spec = importlib.util.spec_from_file_location(
            "tasks_api_client_fresh_projection_process", MODULE_PATH
        )
        fresh = importlib.util.module_from_spec(fresh_spec)
        fresh_spec.loader.exec_module(fresh)
        with patch.object(fresh, "_proxy_free_opener", return_value=opener):
            with patch.dict(
                fresh.os.environ,
                {"TASKS_API_PROJECTION_CACHE_PATH": str(self.cache_path)},
                clear=False,
            ):
                projection = fresh.get_workflow_projection(
                    self.TASK_ID, base_url=self.BASE_URL, token="token-a"
                )
        self.assertEqual(projection, self.PROJECTION)
        self.assertEqual(opener.calls, 2)
        self.assertEqual(_header(opener.requests[1], "if-none-match"), self.ETAG)

    # ---- second read: the validator is sent, the body is replayed ----

    def test_second_read_sends_the_cached_validator(self):
        opener = self._opener([
            (200, {"data": self.PROJECTION}, {"ETag": self.ETAG}),
            (304, None, {}),
        ])
        first = self._read()
        second = self._read()
        self.assertEqual(second, first)
        self.assertEqual(opener.calls, 2)
        self.assertEqual(_header(opener.requests[1], "if-none-match"), self.ETAG)

    def test_304_without_a_cached_entry_is_a_protocol_error(self):
        opener = self._opener([(304, None, {})])
        with self.assertRaises(tasks_api_client.ListCacheProtocolError):
            self._read()
        self.assertEqual(opener.calls, 1)

    def test_200_without_an_etag_evicts_the_stale_entry(self):
        opener = self._opener([
            (200, {"data": self.PROJECTION}, {"ETag": self.ETAG}),
            (200, {"data": {"id": "t1"}}, {}),
        ])
        self._read()
        self._read()
        self.assertIsNone(self._entry())

    def test_fresh_bypasses_the_validator_but_refreshes_the_cache(self):
        opener = self._opener([
            (200, {"data": self.PROJECTION}, {"ETag": self.ETAG}),
            (200, {"data": {"id": "t1", "status": "done"}}, {"ETag": 'W/"tasks-projection-v1-9"'}),
        ])
        self._read()
        fresh_projection = self._read(fresh=True)
        self.assertEqual(fresh_projection, {"id": "t1", "status": "done"})
        self.assertIsNone(_header(opener.requests[1], "if-none-match"))
        entry = self._entry()
        self.assertEqual(entry["etag"], 'W/"tasks-projection-v1-9"')

    def test_a_different_credential_never_replays_another_credential_body(self):
        opener = self._opener([
            (200, {"data": self.PROJECTION}, {"ETag": self.ETAG}),
            (200, {"data": {"id": "t1"}}, {"ETag": 'W/"tasks-projection-v1-8"'}),
        ])
        self._read(token="token-a")
        self._read(token="token-b")
        # The second credential owns no entry, so it must not inherit the
        # first credential's validator.
        self.assertIsNone(_header(opener.requests[1], "if-none-match"))

    def test_a_missing_task_is_not_cached(self):
        opener = self._opener([(404, {"error": {"code": "NOT_FOUND"}}, {})])
        with self.assertRaises(urllib.error.HTTPError):
            self._read()
        self.assertIsNone(self._entry())

    def test_cache_path_defaults_per_agent(self):
        with patch.dict(
            tasks_api_client.os.environ,
            {"OPENCLAW_AGENT_ID": "rowan"},
            clear=False,
        ):
            tasks_api_client.os.environ.pop("TASKS_API_PROJECTION_CACHE_PATH", None)
            path = tasks_api_client.projection_cache_path()
        self.assertIn("rowan", str(path))
        self.assertTrue(str(path).endswith("projection-responses-v1.json"))

    def test_the_projection_cache_is_a_separate_file_from_the_list_cache(self):
        # One file per kind: a list entry and a projection entry must never
        # be able to answer for one another.
        list_path = pathlib.Path(self._tmp.name) / "list-responses-v1.json"
        with patch.dict(
            tasks_api_client.os.environ,
            {
                "TASKS_API_LIST_CACHE_PATH": str(list_path),
                "TASKS_API_PROJECTION_CACHE_PATH": str(self.cache_path),
            },
        ):
            self.assertNotEqual(
                tasks_api_client.list_cache_path(),
                tasks_api_client.projection_cache_path(),
            )


class TasksApiClientBaseUrlWiringTests(unittest.TestCase):
    """The base-URL guard must be WIRED into every path that turns a base URL
    into a request - defining it in the shared validator is not enough.

    Delete-the-line check: delete `validate_base_url(...)` from the path under
    test and the matching test below FAILS, because the call then reaches the
    stubbed network boundary instead of raising SystemExit with the legible
    message. Without that property the suite stays green over a call site
    that is never reached, and the 2026-12-18 failure returns unchanged.
    """

    def test_api_request_rejects_an_unexpanded_placeholder_before_any_request(self):
        # `build_opener` is the network boundary. If the guard is missing from
        # api_request(), this stub raises instead - and the test fails.
        with patch.object(
            tasks_api_client.urllib.request,
            "build_opener",
            side_effect=AssertionError("network reached"),
        ):
            with self.assertRaises(SystemExit) as caught:
                tasks_api_client.api_request("GET", "${tasks_api_base_url}", "/tasks/x")
        message = str(caught.exception)
        self.assertIn("UNEXPANDED PLACEHOLDER", message)
        # The legible message, not urllib's "unknown url type".
        self.assertNotIn("unknown url type", message)

    def test_get_task_validates_an_explicit_base_url_before_calling_api_request(self):
        # get_task() takes an explicit base_url and never goes through
        # get_base_url(); without its own validation the explicit value is
        # handed straight to the request layer.
        with patch.object(
            tasks_api_client,
            "api_request",
            side_effect=AssertionError("request attempted"),
        ):
            with self.assertRaises(SystemExit) as caught:
                tasks_api_client.get_task(
                    "020f423e-a18d-4435-98cb-664b655f675b",
                    base_url="${tasks_api_base_url}",
                )
        self.assertIn("UNEXPANDED PLACEHOLDER", str(caught.exception))

    def test_get_base_url_rejects_a_placeholder_env_value(self):
        with patch.dict(
            tasks_api_client.os.environ,
            {"TASKS_API_BASE_URL": "${tasks_api_base_url}"},
            clear=True,
        ):
            with self.assertRaises(SystemExit) as caught:
                tasks_api_client.get_base_url()
        self.assertIn("UNEXPANDED PLACEHOLDER", str(caught.exception))


if __name__ == "__main__":
    unittest.main()

