import importlib.util
import json
import os
import pathlib
import sys
import unittest
from unittest import mock

MODULE_PATH = pathlib.Path(__file__).with_name("create_code_task.py")
SPEC = importlib.util.spec_from_file_location("create_code_task", MODULE_PATH)
create_code_task = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(create_code_task)


class StubTransport:
    """Records every call and can be told to drop the marker comment."""

    def __init__(self, *, drop_marker: bool = False) -> None:
        self.calls: list[tuple[str, str, dict | None]] = []
        self.drop_marker = drop_marker
        self.next_id = "11111111-2222-3333-4444-555555555555"

    def __call__(self, method, path, payload=None, **kwargs):
        self.calls.append((method, path, payload))
        if method == "POST" and path == "/tasks":
            return {"id": self.next_id, "status": "open"}
        if method == "POST" and path.endswith("/comments"):
            if self.drop_marker:
                # The comment is accepted by the API but does not stick.
                return {"id": "comment-1"}
            return {"id": "comment-1"}
        if method == "GET":
            comments = []
            if not self.drop_marker:
                comments = [
                    {
                        "id": "comment-1",
                        "author": self.author,
                        "text": self.marker_text,
                    }
                ]
            return {"id": self.next_id, "status": "open", "comments": comments}
        raise AssertionError(f"unexpected call {method} {path}")

    marker_text = ""
    author = "Rowan"


class BuildMarkerTests(unittest.TestCase):
    def test_design_marker_form(self):
        self.assertEqual(
            create_code_task.build_marker(
                "https://github.com/org/repo/blob/main/docs/specs/x-tech-design.md", None
            ),
            "[tech-design] https://github.com/org/repo/blob/main/docs/specs/x-tech-design.md",
        )

    def test_waiver_marker_form(self):
        self.assertEqual(
            create_code_task.build_marker(None, "docs-only change"),
            "[tech-design-not-required] docs-only change",
        )

    def test_refuses_to_file_without_a_marker(self):
        # The whole point of the pre-flight check: no marker -> no task.
        with self.assertRaises(ValueError) as ctx:
            create_code_task.build_marker(None, None)
        self.assertIn("dead on arrival", str(ctx.exception))

    def test_refuses_both_forms_at_once(self):
        with self.assertRaises(ValueError):
            create_code_task.build_marker("https://example.com/x.md", "reason")

    def test_refuses_empty_waiver_reason(self):
        with self.assertRaises(ValueError) as ctx:
            create_code_task.build_marker(None, "   ")
        self.assertIn("non-empty reason", str(ctx.exception))

    def test_refuses_a_non_url_design(self):
        with self.assertRaises(ValueError):
            create_code_task.build_marker("docs/specs/x.md", None)


class EnvelopeTests(unittest.TestCase):
    def test_unwraps_the_data_envelope(self):
        self.assertEqual(
            create_code_task.unwrap({"data": {"id": "abc", "comments": []}}),
            {"id": "abc", "comments": []},
        )

    def test_null_data_degrades_to_an_empty_dict(self):
        self.assertEqual(create_code_task.unwrap({"data": None}), {})

    def test_a_bare_object_is_passed_through(self):
        self.assertEqual(create_code_task.unwrap({"id": "abc"}), {"id": "abc"})


class MarkerDetectionTests(unittest.TestCase):
    def test_marker_must_be_the_tag_at_the_start(self):
        self.assertTrue(create_code_task.comment_is_marker("[tech-design] https://x/y.md"))
        self.assertTrue(create_code_task.comment_is_marker("[tech-design-not-required] why"))
        # The lobster matches a TAG, not a mention.
        self.assertFalse(
            create_code_task.comment_is_marker("Please add [tech-design] <url> to the task")
        )
        self.assertFalse(create_code_task.comment_is_marker("no marker here"))
        self.assertFalse(create_code_task.comment_is_marker(None))

    def test_task_carries_marker(self):
        task = {"comments": [{"text": "[tech-design-not-required] why"}]}
        self.assertTrue(create_code_task.task_carries_marker(task))
        self.assertFalse(create_code_task.task_carries_marker({"comments": []}))
        self.assertFalse(create_code_task.task_carries_marker({}))


class CredentialTests(unittest.TestCase):
    """The credential must be the agent's own, or nothing is written."""

    def test_token_resolution_fails_closed_without_an_agent(self):
        # The generic TASKS_API_APPROVAL_TOKEN is Quinn's service credential in
        # this environment, so an unscoped fallback files every task and every
        # marker comment under Quinn's name.
        with mock.patch.dict(
            os.environ, {"TASKS_API_APPROVAL_TOKEN": "generic"}, clear=True
        ):
            with self.assertRaises(SystemExit):
                create_code_task.resolve_token()

    def test_token_resolution_uses_the_agent_scoped_credential(self):
        with mock.patch.dict(
            os.environ,
            {
                "ROWAN_TASKS_API_APPROVAL_TOKEN": "scoped",
                "TASKS_API_APPROVAL_TOKEN": "generic",
            },
            clear=True,
        ):
            self.assertEqual(create_code_task.resolve_token("rowan"), "scoped")

    def test_explicit_agent_wins_over_the_runtime_agent_id(self):
        with mock.patch.dict(
            os.environ,
            {
                "OPENCLAW_AGENT_ID": "quinn",
                "ROWAN_TASKS_API_APPROVAL_TOKEN": "scoped",
                "QUINN_TASKS_API_APPROVAL_TOKEN": "quinn-token",
            },
            clear=True,
        ):
            self.assertEqual(create_code_task.resolve_agent("rowan"), "rowan")


class CreateCodeTaskTests(unittest.TestCase):
    def _run(self, transport, **kwargs):
        transport.marker_text = "[tech-design-not-required] docs-only change"
        kwargs.setdefault("agent", None)
        return create_code_task.create_code_task(
            title="t",
            description="d",
            marker="[tech-design-not-required] docs-only change",
            transport=transport,
            **kwargs,
        )

    def test_happy_path_creates_a_code_task_and_verifies_the_marker(self):
        transport = StubTransport()
        summary = self._run(transport)
        self.assertTrue(summary["markerVerified"])
        self.assertEqual(summary["id"], transport.next_id)

        methods = [(m, p) for m, p, _ in transport.calls]
        self.assertEqual(methods[0], ("POST", "/tasks"))
        self.assertEqual(methods[1], ("POST", f"/tasks/{transport.next_id}/comments"))
        self.assertEqual(methods[2], ("GET", f"/tasks/{transport.next_id}"))

        create_payload = transport.calls[0][2]
        self.assertEqual(create_payload["taskType"], "code")
        self.assertEqual(
            transport.calls[1][2],
            {"text": "[tech-design-not-required] docs-only change"},
        )

    def test_a_dropped_marker_comment_fails_the_pre_flight_check(self):
        # The bite: the API accepts the comment but it does not stick, so the
        # task would be born dead. The script must refuse to call it filed.
        transport = StubTransport(drop_marker=True)
        with self.assertRaises(RuntimeError) as ctx:
            self._run(transport)
        self.assertIn("dead on arrival", str(ctx.exception))

    def test_a_mis_attributed_marker_comment_fails_the_run(self):
        # The API attributed the comment to another agent: the write is
        # permanent and cannot be undone, so the run must fail loudly.
        transport = StubTransport()
        transport.author = "Quinn"
        with self.assertRaises(RuntimeError) as ctx:
            self._run(transport, agent="rowan")
        self.assertIn("attributed to", str(ctx.exception))

    def test_main_refuses_to_write_anything_without_a_marker(self):
        transport = StubTransport()
        with mock.patch.object(create_code_task, "request", transport):
            code = create_code_task.main(
                [
                    "--title",
                    "t",
                    "--description",
                    "d",
                ]
            )
        self.assertEqual(code, 2)
        self.assertEqual(transport.calls, [])

    def test_main_refuses_to_write_anything_without_an_agent(self):
        transport = StubTransport()
        with mock.patch.dict(os.environ, {}, clear=True):
            with mock.patch.object(create_code_task, "request", transport):
                with self.assertRaises(SystemExit):
                    create_code_task.main(
                        [
                            "--title",
                            "t",
                            "--description",
                            "d",
                            "--tech-design-not-required",
                            "docs-only change",
                        ]
                    )
        self.assertEqual(transport.calls, [])

    def test_dry_run_writes_nothing(self):
        transport = StubTransport()
        with mock.patch.object(create_code_task, "request", transport):
            code = create_code_task.main(
                [
                    "--title",
                    "t",
                    "--description",
                    "d",
                    "--tech-design-not-required",
                    "docs-only change",
                    "--agent",
                    "rowan",
                    "--dry-run",
                ]
            )
        self.assertEqual(code, 0)
        self.assertEqual(transport.calls, [])


if __name__ == "__main__":
    unittest.main()
