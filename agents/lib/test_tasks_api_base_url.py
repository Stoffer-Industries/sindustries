"""Unit tests for the shared Tasks API base-URL validator.

Covers the failure this guard exists for: on 2026-12-18 BOTH Task Lobsters
runs (feature and content) failed at startup because ``TASKS_API_BASE_URL``
arrived as the literal string ``${tasks_api_base_url}`` instead of a URL.
urllib answered "unknown url type: ${tasks_api_base_url}", which named
neither the variable nor the cause, and both captured JSON files were empty.

- AC1 — a URL that is usable is returned unchanged (trimmed).
- AC2 — an UNEXPANDED PLACEHOLDER is rejected with a message that names the
  cause and the variable, not merely "invalid URL".
- AC3 — an empty value and a non-http(s) value are each rejected with a
  message that says what to do about them.
- AC4 — the guard never reaches the network: it is a pure check on the string.
"""

from __future__ import annotations

import unittest

from agents.lib.tasks_api_base_url import validate_base_url


class ValidateBaseUrlTests(unittest.TestCase):
    def test_accepts_a_usable_url(self):
        self.assertEqual(
            validate_base_url("https://tasks-api.sindustries.co.nz/api/v1"),
            "https://tasks-api.sindustries.co.nz/api/v1",
        )

    def test_trims_surrounding_whitespace(self):
        self.assertEqual(
            validate_base_url("  https://tasks-api.sindustries.co.nz/api/v1  "),
            "https://tasks-api.sindustries.co.nz/api/v1",
        )

    def test_accepts_http_localhost(self):
        self.assertEqual(
            validate_base_url("http://localhost:4001/api/v1"),
            "http://localhost:4001/api/v1",
        )

    def test_accepts_an_uppercase_scheme_because_urllib_does(self):
        # urllib is case-INSENSITIVE about the scheme ("HTTPS://host" is a
        # valid URL for it), so a guard that compares case-sensitively would
        # reject a URL urllib would have accepted.
        self.assertEqual(
            validate_base_url("HTTPS://tasks-api.sindustries.co.nz/api/v1"),
            "HTTPS://tasks-api.sindustries.co.nz/api/v1",
        )

    def test_rejects_the_unexpanded_placeholder_that_broke_the_lobsters(self):
        with self.assertRaises(SystemExit) as caught:
            validate_base_url("${tasks_api_base_url}")
        message = str(caught.exception)
        self.assertIn("UNEXPANDED PLACEHOLDER", message)
        self.assertIn("TASKS_API_BASE_URL", message)
        # The message must name the cause, not just "bad URL".
        self.assertNotIn("unknown url type", message)

    def test_rejects_a_bare_shell_variable(self):
        with self.assertRaises(SystemExit) as caught:
            validate_base_url("$TASKS_API_BASE_URL")
        self.assertIn("UNEXPANDED PLACEHOLDER", str(caught.exception))

    def test_rejects_an_empty_value_with_actionable_guidance(self):
        with self.assertRaises(SystemExit) as caught:
            validate_base_url("")
        message = str(caught.exception)
        self.assertIn("TASKS_API_BASE_URL is required", message)
        self.assertIn("~/.openclaw/.env", message)

    def test_rejects_a_non_http_value(self):
        with self.assertRaises(SystemExit) as caught:
            validate_base_url("not-a-url")
        message = str(caught.exception)
        self.assertIn("not an http(s) URL", message)

    def test_names_the_source_variable_when_told_to(self):
        with self.assertRaises(SystemExit) as caught:
            validate_base_url("", source="MY_OTHER_BASE_URL")
        self.assertIn("MY_OTHER_BASE_URL", str(caught.exception))

    def test_does_not_reach_the_network(self):
        # A syntactically valid but unreachable host passes: this guard checks
        # the shape of the value, and the request's own timeout owns
        # reachability. A validator that probed the network would turn a
        # misconfigured URL into a slow hang.
        self.assertEqual(
            validate_base_url("https://tasks-api.invalid.example/api/v1"),
            "https://tasks-api.invalid.example/api/v1",
        )


if __name__ == "__main__":
    unittest.main()
