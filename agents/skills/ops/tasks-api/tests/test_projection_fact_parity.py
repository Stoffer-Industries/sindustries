"""Client/server parity for the compact projection's new facts.

Task feb028e2, slice 3a: the server now ships `deliveryUrls`, `markerClass`
and `techDesignRef` so the queue can stop reading those facts out of the
comment BODY (slice 3c removes the body).

Moving a rule from the client to the server creates a rule that can DRIFT:
two implementations, one expectation. The server's copies live in
`services/tasks-api/src/routes/tasks/_workflowProjection.ts`
(`extractDeliveryUrls`, `markerClassFor`, `taggedValue`).

This file pins the CLIENT's copies to the SAME expectation table the server's
`workflow-projection-facts.test.ts` uses. A change to one implementation that
the other does not follow breaks the test on the side that moved — which is
the point: the drift is caught, not documented.

The client's own behaviour (the gate verdict) is unchanged by this slice; the
client keeps reading the body until slice 3b moves it onto the facts.
"""

import importlib.util
import pathlib
import unittest

SCRIPTS = pathlib.Path(__file__).parents[1] / "scripts"


def _load(name: str, path: pathlib.Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


agent_task_queue = _load("agent_task_queue", SCRIPTS / "agent_task_queue.py")
pending_tech_design_approvals = _load(
    "pending_tech_design_approvals", SCRIPTS / "pending_tech_design_approvals.py"
)

# The expectation table. The SAME cases, with the SAME expectations, are in
# `services/tasks-api/test/workflow-projection-facts.test.ts`.
URL_CASES = [
    (
        "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1202",
        ["https://github.com/Stoffer-Industries/sindustries/pull/1202"],
    ),
    (
        "[implementer-prs] https://example.test/pull/1 and https://example.test/pull/2",
        ["https://example.test/pull/1", "https://example.test/pull/2"],
    ),
    # The tail trim: a sentence-final period or a closing paren is not part
    # of the URL.
    ("[implementer-prs] https://example.test/pull/1.", ["https://example.test/pull/1"]),
    ("[implementer-prs] (https://example.test/pull/1)", ["https://example.test/pull/1"]),
    # De-duplication: the same URL twice is one URL.
    (
        "[implementer-prs] https://example.test/pull/1 https://example.test/pull/1",
        ["https://example.test/pull/1"],
    ),
    # Not a URL at all.
    ("[implementer-prs] no link here", []),
    # Only http/https.
    ("[implementer-prs] ftp://example.test/pull/1", []),
    # A `)` inside the path is excluded by the rule, so the URL stops there.
    ("[implementer-prs] https://example.test/pull/1)", ["https://example.test/pull/1"]),
]

TECH_DESIGN_CASES = [
    (
        "[tech-design] https://github.com/Stoffer-Industries/sindustries/blob/branch/docs/specs/x.md",
        "https://github.com/Stoffer-Industries/sindustries/blob/branch/docs/specs/x.md",
    ),
    # Whitespace around the tag and the value is trimmed.
    ("   [tech-design]   https://example.test/design.md   ", "https://example.test/design.md"),
    # A comment that MERELY MENTIONS the tag carries no value.
    ("please see [tech-design] above", None),
    # The tag with no value carries none.
    ("[tech-design]", None),
    # Whitespace BEFORE the tag, and nothing after it. The remainder must
    # be sliced from the TRIMMED body: the server's filter that picks the
    # tagged comment (the oldest one whose remainder is non-empty) used to
    # slice the RAW body, so this comment's remainder read as "n]" —
    # non-empty — and it shadowed a later, valid `[tech-design]` comment.
    ("   [tech-design]", None),
    # A different tag is a different tag.
    ("[tech-design-not-required] because it is a chore", None),
]

# Which comment WINS when a task carries several. The client's rule is the
# FIRST NON-EMPTY tagged value (`tech_design_url`); the server's rule is the
# oldest tagged comment whose remainder is non-empty. The two must agree, or
# the projection reports `hasTechDesign: true` with `techDesignRef: null`
# and the task drops out of the pending-approvals list.
#
# The SAME cases are exercised against the real SQL in
# `services/tasks-api/test/workflow-projection.integration.test.ts`.
TECH_DESIGN_SELECTION_CASES = [
    # One comment: the only value.
    (["[tech-design] https://example.test/design.md"], "https://example.test/design.md"),
    # The first comment's remainder is empty, so the second one wins. This
    # is the case the raw-body filter got wrong.
    (
        ["   [tech-design]", "[tech-design] https://example.test/design.md"],
        "https://example.test/design.md",
    ),
    # The first comment does not START with the tag, so it is not a match.
    (
        ["please see [tech-design] above", "[tech-design] https://example.test/design.md"],
        "https://example.test/design.md",
    ),
    # No comment carries a value at all.
    (["   [tech-design]"], None),
]

# The checklist rule the client's classifier reads out of the progress
# comment's body today: a case-insensitive substring test. The server ships
# the same fact (`reportsMissingDelivery`) so the body can go (slice 3b).
MISSING_DELIVERY_CASES = [
    ("[code-task-progress-checklist]\n- missing `[implementer-prs]`\n", True),
    ("[code-task-progress-checklist]\n- missing `[rowan-prs]`\n", False),
    ("[code-task-progress-checklist]\n- all steps done\n", False),
    ("[code-task-progress-checklist]\n- MISSING `[implementer-prs]`\n", True),
    ("the checklist says Missing `[implementer-prs]` today", True),
    ("", False),
]


class DeliveryUrlRuleParityTest(unittest.TestCase):
    """The URL rule the server now ships must equal the client's."""

    def test_client_url_extraction_matches_the_shared_table(self):
        for body, expected in URL_CASES:
            with self.subTest(body=body):
                self.assertEqual(agent_task_queue._delivery_urls([body]), expected)

    def test_client_url_extraction_is_stable_across_calls(self):
        # A module-level regex with `lastIndex` state would make the second
        # call return a different answer. The rule is called once per task.
        for body, expected in URL_CASES:
            with self.subTest(body=body):
                agent_task_queue._delivery_urls([body])
                self.assertEqual(agent_task_queue._delivery_urls([body]), expected)


class TaggedValueRuleParityTest(unittest.TestCase):
    """The tagged-value rule the server now ships must equal the client's."""

    def test_client_tagged_value_matches_the_shared_table(self):
        for body, expected in TECH_DESIGN_CASES:
            with self.subTest(body=body):
                # `tech_design_url` is the reader's rule: the FIRST NON-EMPTY
                # tagged value. The server's `techDesignRef` is this rule.
                self.assertEqual(pending_tech_design_approvals.tech_design_url(
                    {"comments": [{"text": body}]}
                ), expected)
                # `tagged_values` is the raw rule: it keeps an EMPTY remainder
                # (the tag with nothing after it) and skips a body that does
                # not START with the tag.
                values = pending_tech_design_approvals.tagged_values(
                    [{"text": body}], "[tech-design]"
                )
                self.assertEqual([value for value in values if value], [expected] if expected else [])

    def test_client_picks_the_first_non_empty_tagged_value(self):
        # The rule the server's SQL filter implements: the oldest tagged
        # comment whose remainder is non-empty. A comment whose remainder is
        # empty does not shadow a later, valid one.
        for bodies, expected in TECH_DESIGN_SELECTION_CASES:
            with self.subTest(bodies=bodies):
                self.assertEqual(
                    pending_tech_design_approvals.tech_design_url(
                        {"comments": [{"text": body} for body in bodies]}
                    ),
                    expected,
                )


class MissingDeliveryRuleParityTest(unittest.TestCase):
    """The checklist rule the server now ships must equal the client's."""

    def test_client_missing_delivery_rule_matches_the_shared_table(self):
        for body, expected in MISSING_DELIVERY_CASES:
            with self.subTest(body=body):
                self.assertEqual(
                    agent_task_queue.MISSING_DELIVERY_NEEDLE in body.lower(),
                    expected,
                )

    def test_the_client_facts_path_reads_the_shipped_fact_not_the_prose(self):
        """The projection's shipped fact wins over the prose it came from.

        The prose below says the checklist is fine while the shipped fact
        says the delivery is missing. The client must follow the FACT —
        that is the whole point of the slice: the body can then go.
        """
        projection = {
            "techDesignRef": None,
            "latestProgressComment": {
                "text": "[code-task-progress-checklist]\n- all steps done\n",
                "reportsMissingDelivery": True,
            },
        }
        facts = agent_task_queue._comment_facts(projection)
        self.assertTrue(facts["reportsMissingDelivery"])


if __name__ == "__main__":
    unittest.main()
