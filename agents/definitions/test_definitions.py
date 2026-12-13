import pathlib
import re
import unittest

DEFINITIONS = pathlib.Path(__file__).parent


def _python_blocks(text: str) -> list[str]:
    """Return the contents of every ```python fenced block in ``text``.

    Used by the contract tests to assert what the *documented code* does,
    separately from what the surrounding prose says about it. A helper named
    in a "do not use this" sentence is the guidance working; a blanket
    substring ban over the whole document would forbid exactly the wording
    that closes the hole.
    """
    return re.findall(r"```python\n(.*?)```", text, flags=re.DOTALL)


class AshDefinitionContractTest(unittest.TestCase):
    def test_ash_is_a_complete_source_definition(self):
        required = {
            "SOUL.md", "IDENTITY.md", "USER.md", "TOOLS.md",
            "HEARTBEAT.md", "WORKFLOW.md", "DoD.md",
        }
        self.assertEqual(required, {path.name for path in (DEFINITIONS / "ash").glob("*.md")})
        readme = (DEFINITIONS / "README.md").read_text()
        self.assertIn("source of truth", readme)
        self.assertIn("agents/definitions/ash/", readme)

    def test_ash_execution_docs_pin_attention_and_escalation_semantics(self):
        docs = "\n".join(
            (DEFINITIONS / "ash" / name).read_text()
            for name in ("TOOLS.md", "HEARTBEAT.md", "WORKFLOW.md")
        )
        for phrase in (
            "qa_agent",
            "attentionOwners[0]",
            "comments are audit",
            "Repeated",
            "OpenClaw/runtime",
            "Quinn is the highest agent escalation",
            'attentionOwners=["Tom"]',
            "no escalation beyond him",
        ):
            self.assertIn(phrase, docs)

    def test_terminal_tom_is_distinguished_from_dormant_tail(self):
        workflow = (DEFINITIONS / "ash" / "WORKFLOW.md").read_text()
        self.assertIn("Tom at position 0", workflow)
        self.assertIn("appearing later in a tail remains dormant", workflow)
        self.assertIn("ordinary delivery evidence fails", workflow)
        self.assertIn("route by capability", workflow)
        self.assertIn("gate-owner fallback when `attentionOwners` is empty", workflow)
        self.assertIn("position 0 acts and Ash's gate fallback is dormant", workflow)


class AttentionOwnerActionContractTest(unittest.TestCase):
    """The attention-owner contract must stay stated in the definitions.

    This test was green when it landed, and it was right. The commit that
    added it (`154aeb4f`, "docs(agents): make attention owners active unblock
    handoffs") also rewrote the two definition files it reads; at that
    revision all seven clauses it asserted were present -- five in
    `quinn/HEARTBEAT.md`, two in `rowan/WORKFLOW.md` -- and the suite ran
    4 tests, OK.

    It went red on 2026-11-25, in `34158ebe` ("docs(quinn): regenerate
    heartbeat with incident skill"), which regenerated `quinn/HEARTBEAT.md`
    and dropped five of the seven clauses -- the five Quinn owns -- while
    leaving Rowan's two in place. The contract drifted out from under a
    correct guard. Nobody noticed for 17 days, because
    `agents/definitions` was absent from CI's unittest discover list: a
    directory whose tests never run cannot report that its own contract
    stopped matching.

    Reading this history needs the same normalisation the assertion uses.
    These clauses are line-wrapped in the definition files and the test
    matches on whitespace-normalised text, so a literal `git log -S "<clause>"`
    or `grep "<clause>"` over the raw file reports a clause as absent even at
    the revision that introduced it -- the string is split across lines. Read
    history under the normalisation, not with a raw line match.

    The clauses below are the current wording of that same contract, asserted
    per file rather than against one concatenated blob: a clause that moves
    between the two files now names the file that lost it, instead of being
    silently satisfied by whichever file happens to mention it.
    """

    QUINN_CLAUSES = (
        "A later Quinn slot is not actionable",
        "Quinn must not add herself as a dormant tail",
        "investigate the blocker, take one concrete unblock action",
        "remove Quinn while preserving genuine later slots",
    )

    ROWAN_CLAUSES = (
        "Every position-0 owner is an active blocker owner",
        "not a passive watch state",
        "must investigate and take a concrete unblock action on its next heartbeat",
        "route Quinn to position 0 only when Quinn owns the current OpenClaw/runtime blocker",
        "never place Quinn in a later dormant slot as a reviewer or future convenience",
        "remove or advance itself when resolved",
        "Use the PR review request mechanism for review work",
    )

    def test_quinn_attention_owner_is_active_unblock_not_passive_review(self):
        documents = (
            ("quinn/HEARTBEAT.md", DEFINITIONS / "quinn" / "HEARTBEAT.md", self.QUINN_CLAUSES),
            ("rowan/WORKFLOW.md", DEFINITIONS / "rowan" / "WORKFLOW.md", self.ROWAN_CLAUSES),
        )
        for label, path, clauses in documents:
            # Normalised: a clause that wraps across lines is still a clause.
            text = " ".join(path.read_text().split())
            for phrase in clauses:
                with self.subTest(file=label, phrase=phrase):
                    self.assertIn(phrase, text)


class UnifiedQueuePathContractTest(unittest.TestCase):
    """A relative path in an agent definition fails open, not closed.

    Lox's HEARTBEAT.md pointed the unified queue at `scripts/agent_task_queue.py`,
    which resolves from no working directory the heartbeat actually runs in. The
    pass could not run the sanctioned command, fell back to reading the Tasks API
    directly, and that fallback output was recorded in incident state as fact and
    reported to Tom twice before the path was checked against the file it names.

    Every definition that invokes the unified queue or the incident-queue CLI must
    therefore anchor the path it runs.
    """

    QUEUE_INVOCATIONS = ("agent_task_queue.py", "incident_queue")
    ANCHORS = ("/Users/quinnstoffer/", "~/.openclaw/")

    def test_queue_invocations_in_definitions_are_anchored(self):
        offenders = []
        for heartbeat in sorted(DEFINITIONS.glob("*/HEARTBEAT.md")):
            for number, line in enumerate(heartbeat.read_text().splitlines(), start=1):
                if not any(invocation in line for invocation in self.QUEUE_INVOCATIONS):
                    continue
                if not any(anchor in line for anchor in self.ANCHORS):
                    offenders.append(
                        f"{heartbeat.relative_to(DEFINITIONS)}:{number}: {line.strip()}"
                    )
        self.assertEqual(
            [],
            offenders,
            "queue paths must be anchored to an absolute or ~-anchored location:\n"
            + "\n".join(offenders),
        )


class UnverifiedRegistryContractTest(unittest.TestCase):
    """Every definition that runs the incident-queue CLI must honour exit 3.

    The CLI exits `3` when a state file could not be read or parsed, because
    an unreadable registry is not an empty one. A definition that does not
    know about exit 3 has no guidance for what to do with an UNVERIFIED run,
    and the counts it printed may silently exclude a CRITICAL incident.
    """

    def test_every_definition_running_the_incident_queue_knows_about_unverified(self):
        offenders = []
        for heartbeat in sorted(DEFINITIONS.glob("*/HEARTBEAT.md")):
            text = heartbeat.read_text()
            if "incident_queue" not in text:
                continue
            if "UNVERIFIED" not in text:
                offenders.append(f"{heartbeat.relative_to(DEFINITIONS)}: no UNVERIFIED guidance")
        self.assertEqual(
            [],
            offenders,
            "definitions running the incident-queue CLI must document the "
            "UNVERIFIED / exit-3 path:\n" + "\n".join(offenders),
        )

    def test_unverified_guidance_does_not_withhold_the_counts(self):
        """UNVERIFIED is an addition to the summary, not a replacement for it.

        `render_text` still prints the counts, the "N incident(s) waiting on
        you." line and the top unblock for the records that *did* load, and
        the queue's own regression test asserts the top unblock survives a
        partially-readable registry. A definition that tells the agent to
        withhold the counts until it re-runs contradicts that behaviour and
        re-hides the top unblock behind a banner — the exact defect the
        second commit of this PR fixed in the code.

        The substring check is done on whitespace-normalised text because the
        clause can wrap across lines, and a wrapped clause is still a clause.
        """
        required = ("UNVERIFIED", "must still be reported", "brctl download")
        offenders = []
        for heartbeat in sorted(DEFINITIONS.glob("*/HEARTBEAT.md")):
            text = heartbeat.read_text()
            if "incident_queue" not in text:
                continue
            normalised = " ".join(text.split())
            for phrase in required:
                if phrase not in normalised:
                    offenders.append(
                        f"{heartbeat.relative_to(DEFINITIONS)}: missing {phrase!r}"
                    )
            if "before reporting any count" in normalised:
                offenders.append(
                    f"{heartbeat.relative_to(DEFINITIONS)}: withholds the counts "
                    "until a re-run, which contradicts render_text"
                )
        self.assertEqual(
            [],
            offenders,
            "UNVERIFIED guidance must state that the counts and the top unblock "
            "are still reported, and must not withhold them:\n" + "\n".join(offenders),
        )

    def test_lox_heartbeat_documents_the_unverified_path(self):
        lox = (DEFINITIONS / "lox" / "HEARTBEAT.md").read_text()
        for phrase in (
            "UNVERIFIED",
            "exits `3`",
            "Top unblock",
            "brctl download",
        ):
            self.assertIn(phrase, lox)

    def test_quinn_heartbeat_does_not_destroy_incidents_on_a_read_failure(self):
        """A read failure must not be swallowed into an empty registry.

        `read_ops_state()` used to catch every exception and return
        `{"incidents": {}}`. The documented pattern then calls
        `write_ops_state(state)`, which opens the file with "w" — so the
        swallowed failure truncated the real state file and destroyed every
        incident in it. The next run read a valid-but-empty registry and
        reported a verified clean queue, produced by the failure path.

        The check targets the python code blocks, not the prose: naming the
        helper in a "do not use this" sentence is the guidance working, and a
        blanket substring ban would forbid exactly the wording that closes
        the hole.
        """
        quinn = (DEFINITIONS / "quinn" / "HEARTBEAT.md").read_text()
        normalised = " ".join(quinn.split())
        self.assertNotIn(
            'return {"incidents": {}}',
            normalised,
            "read_ops_state must not turn a read failure into an empty registry: "
            "the write path truncates the file and would destroy every incident",
        )
        for block in _python_blocks(quinn):
            self.assertNotIn(
                "load_all_incidents",
                block,
                "the documented heartbeat code must not use load_all_incidents(), "
                "which discards read failures and returns a false empty list — "
                "use read_registry() and check `verified`",
            )


if __name__ == "__main__":
    unittest.main()
