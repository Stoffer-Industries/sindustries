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

    def test_prompt_runs_each_lobster_command_exactly_once(self) -> None:
        """A duplicated command block invites a second invocation, whose `>`
        truncates the capture while the first run is still being validated."""
        prompt = self._prompt_text()

        self.assertEqual(prompt.count("feature-task/run.py"), 1)
        self.assertEqual(prompt.count("content-tasks/run.py"), 1)


if __name__ == "__main__":
    unittest.main()
