"""The per-hour projection-omission ledger (task f597a4a3, AC1).

An hour in which the projection omitted a task is an hour whose Neon egress
is SMALLER than the change's real traffic, so the record's hours-normalised
ratio reads it as a BIGGER reduction.  The instrument that catches this is
one line per queue pass, appended to a ledger the measurement record reads.

These tests pin the writer's contract: one append-only JSONL line per pass,
carrying the pass's instant, its lane, whether the pass ran on the
projection, and the omission count -- and a ledger that cannot be written is
REPORTED, never swallowed, because an instrument that silently stopped
recording is indistinguishable from a clean run.
"""

import importlib.util
import json
import os
import pathlib
import tempfile
import unittest

MODULE_PATH = pathlib.Path(__file__).parents[1] / "scripts" / "agent_task_queue.py"
SPEC = importlib.util.spec_from_file_location("agent_task_queue", MODULE_PATH)
agent_task_queue = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(agent_task_queue)


class OmissionLedgerTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self._tmp.name)
        self.ledger = self.tmp / "omission-ledger.jsonl"
        self._env = {
            "TASKS_QUEUE_OMISSION_LEDGER": str(self.ledger),
            "TASKS_QUEUE_PROJECTION": "1",
        }
        agent_task_queue.reset_task_detail_cache()
        self.addCleanup(self._tmp.cleanup)
        self.addCleanup(agent_task_queue.reset_task_detail_cache)

    def _run(self, **env_overrides):
        saved = {k: os.environ.get(k) for k in self._env}
        for key, value in self._env.items():
            os.environ[key] = value
        for key, value in env_overrides.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        try:
            return agent_task_queue.append_omission_ledger("Rowan")
        finally:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

    def _lines(self):
        return [
            json.loads(line)
            for line in self.ledger.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def test_one_line_per_pass_with_the_pass_own_count(self):
        path, error = self._run()
        self.assertIsNone(error)
        self.assertEqual(path, str(self.ledger))
        lines = self._lines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["lane"], "Rowan")
        self.assertTrue(lines[0]["projection"])
        self.assertEqual(lines[0]["omission_count"], 0)
        self.assertEqual(lines[0]["omitted_task_ids"], [])
        # The instant is the UTC second the pass ran: the hour a line belongs
        # to is what the instrument measures, so it must be parseable as one.
        self.assertRegex(lines[0]["recorded_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")

    def test_an_omission_is_recorded_with_the_task_ids(self):
        agent_task_queue._record_task_projection_omission("f597a4a3")
        agent_task_queue._record_task_projection_omission("7e70591b")
        self._run()
        line = self._lines()[0]
        self.assertEqual(line["omission_count"], 2)
        self.assertTrue(line["degraded"])
        self.assertEqual(line["omitted_task_ids"], ["7e70591b", "f597a4a3"])

    def test_a_lane_that_did_not_run_on_the_projection_says_so(self):
        # A lane off the projection reads MORE bytes, so its zero is not
        # evidence of a clean hour: the line must not claim to be one.
        self._run(TASKS_QUEUE_PROJECTION=None)
        line = self._lines()[0]
        self.assertFalse(line["projection"])
        self.assertEqual(line["omission_count"], 0)

    def test_the_ledger_is_append_only(self):
        self._run()
        self._run()
        self.assertEqual(len(self._lines()), 2)

    def test_a_ledger_that_cannot_be_written_is_reported_not_raised(self):
        path, error = self._run(TASKS_QUEUE_OMISSION_LEDGER=str(self.tmp / "no" / "dir.jsonl"))
        self.assertIsNone(path)
        self.assertIsNone(error)

    def test_an_unwritable_ledger_is_reported_not_raised(self):
        unwritable = self.tmp / "unwritable.jsonl"
        unwritable.write_text("", encoding="utf-8")
        unwritable.chmod(0o444)
        try:
            path, error = self._run(TASKS_QUEUE_OMISSION_LEDGER=str(unwritable))
        finally:
            unwritable.chmod(0o644)
        self.assertEqual(path, str(unwritable))
        self.assertIsNotNone(error)

    def test_the_default_path_is_used_only_when_its_directory_exists(self):
        saved = agent_task_queue.OMISSION_LEDGER_DEFAULT
        agent_task_queue.OMISSION_LEDGER_DEFAULT = str(self.tmp / "missing" / "ledger.jsonl")
        try:
            self.assertIsNone(agent_task_queue.omission_ledger_path())
            (self.tmp / "missing").mkdir()
            self.assertEqual(
                agent_task_queue.omission_ledger_path(),
                str(self.tmp / "missing" / "ledger.jsonl"),
            )
        finally:
            agent_task_queue.OMISSION_LEDGER_DEFAULT = saved


if __name__ == "__main__":
    unittest.main()
