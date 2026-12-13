import importlib.util
import pathlib
import unittest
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


if __name__ == "__main__":
    unittest.main()

