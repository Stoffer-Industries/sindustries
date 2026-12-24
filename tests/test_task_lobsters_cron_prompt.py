"""Regression tests for the Task Lobsters cron execution contract."""

import unittest
from pathlib import Path


PROMPT = (
    Path(__file__).resolve().parents[1]
    / "agents"
    / "crons"
    / "prompts"
    / "task-lobsters.md"
)


class TaskLobstersCronPromptTests(unittest.TestCase):
    @staticmethod
    def _prompt_text() -> str:
        return " ".join(PROMPT.read_text().split())

    def test_prompt_requires_foreground_completion_and_process_polling(self) -> None:
        prompt = self._prompt_text()

        self.assertIn("Run both lobster commands in the foreground", prompt)
        self.assertIn("poll that process with `process` until it exits", prompt)
        self.assertIn("Do not proceed to the next section or report success", prompt)

    def test_prompt_requires_both_lobsters_to_reach_terminal_states(self) -> None:
        prompt = self._prompt_text()

        self.assertIn("both lobster commands in the foreground", prompt)
        self.assertIn("each command to reach a terminal state", prompt)
        self.assertIn("one lobster's failure must not prevent the other lobster", prompt)

    def test_prompt_forbids_reading_the_large_capture_with_the_read_tool(self) -> None:
        """The feature envelope is ~2.8 MB; `read` truncates it, so parsing
        what it returns reports a bogus 'malformed JSON' error."""
        prompt = self._prompt_text()

        self.assertIn("Do NOT read `/tmp/task-lobsters/feature.json` with the `read` tool", prompt)
        self.assertIn("json.load(open('/tmp/task-lobsters/feature.json'))", prompt)
        self.assertIn("only trustworthy", prompt)

    def test_prompt_requires_await_results_for_the_feature_lobster(self) -> None:
        """The feature lobster legitimately runs for MINUTES.

        Over 49 healthy cron runs it took 186-757 s (median ~245 s), so the
        exec tool's default `yieldMs` (10 s, capped at 120 s) returns a
        still-running handle long before the lobster finishes. The prompt
        must name `awaitResults: true` (the tool's own documented way to
        block for a bounded result) plus a real `timeoutSeconds` upper
        bound, or the run is a coin flip on whether the capture file is
        read before the lobster has actually finished writing it.
        """
        prompt = self._prompt_text()

        self.assertIn("awaitResults: true", prompt)
        self.assertIn("timeoutSeconds: 1500", prompt)
        self.assertIn("on the `exec` call for BOTH commands", prompt)
        self.assertNotIn("timeout: 1500000", prompt)

    def test_prompt_distinguishes_a_premature_read_from_a_parse_error(self) -> None:
        """An empty capture means it was read too early, not a malformed envelope.

        The shell redirect truncates the capture at start, so a capture read
        before the runner finishes leaves a 0-byte file whose stderr holds
        only partial stdout. The prompt must say so, or the next pass
        reports a lobster defect that does not exist and escalates the
        wrong thing.
        """
        prompt = self._prompt_text()

        self.assertIn("AN EMPTY `feature.json` MEANS THE PROCESS WAS READ BEFORE IT PRINTED THE ENVELOPE", prompt)
        self.assertIn("no traceback and no envelope", prompt)
        self.assertIn("The correct response", prompt)
        self.assertIn("not to escalate it as a lobster defect", prompt)
        self.assertNotIn("KILLED BEFORE", prompt)
        self.assertNotIn("SIGTERM", prompt)

    def test_prompt_runs_each_lobster_command_exactly_once(self) -> None:
        """A duplicated command block invites a second invocation, whose `>`
        truncates the capture while the first run is still being validated."""
        prompt = self._prompt_text()

        self.assertEqual(prompt.count("feature-task/run.py"), 1)
        self.assertEqual(prompt.count("content-tasks/run.py"), 1)


if __name__ == "__main__":
    unittest.main()
