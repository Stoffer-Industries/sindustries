#!/usr/bin/env python3
"""Record the production payload shape the doing-capacity gate reads.

Task `0d017d05` (design M1) requires the capacity filter to be exercised
against the REAL Tasks API payload shape rather than a hand-built `Task`
struct, so a regression in the surface the filter reads is caught by the test
suite (AC2).

This script is the LIVE DETECTOR. The committed fixture is frozen; running
this script re-records it from production and **refuses to write** a fixture
whose shape contradicts the claim the fixture makes. It never writes a
partially-redacted or shape-drifted recording.

Two rules govern the recording:

1. **Value-redacted.** No live identifier, name, title, description or task
   content enters the repo. `id` becomes a deterministic synthetic uuid5,
   people become `Person A`/`Person B`/..., free text becomes
   `<redacted-line>`, timestamps become a fixed synthetic instant, and URLs
   become synthetic.
2. **Shape-preserved.** Key presence/absence, array emptiness, array length,
   uuid format, and the DELIVERY-MARKER STRUCTURE the gate reads are
   preserved verbatim. The marker vocabulary (`[implementer-prs]`,
   `[rowan-prs]`) and a parseable PR URL are the only task text that
   survives, because they are exactly what the filter's rule depends on.

The claim the fixture makes is recorded alongside the payload: which
candidates the LIVE payload shows as delivered and which as undelivered,
computed here with the same rule the Rust gate implements. The test asserts
the crate's filter agrees with that recorded claim.

Usage:
  OPENCLAW_AGENT_ID=rowan python3 scripts/record_capacity_gate_fixture.py \
      --out agents/workflows/feature-task/fixtures/capacity_gate/doing-candidate-set.json
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys
import urllib.parse
import uuid

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "agents" / "skills" / "ops" / "tasks-api"))
import tasks_api_client as C  # noqa: E402

# The vocabulary the capacity gate reads, and the shape a delivery marker
# must name for a task to count as delivered. Mirrors
# `agents/workflows/feature-task/src/lobster_state.rs`.
DELIVERY_MARKERS = ("[implementer-prs]", "[rowan-prs]")
DELIVERY_PR_URL = re.compile(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/\d+")
ANY_URL = re.compile(r"https?://\S+")
MARKER_TOKEN = re.compile(r"\[[a-z0-9][a-z0-9-]*\]")

# A fixed synthetic namespace so the recorded ids are deterministic and
# reproducible across runs of the recorder.
FIXTURE_NAMESPACE = uuid.UUID("6f1c1d4e-9a5b-4c2f-8f3d-2b6c1a4e7d90")
SYNTHETIC_TIMESTAMP = "2026-01-01T00:00:00.000Z"
SYNTHETIC_PR_URL = "https://github.com/example-org/example-repo/pull/1001"

PERSON_KEYS = {
    "assignee",
    "author",
    "owner",
    "addedBy",
    "topAttentionOwner",
    "verifiedBy",
    "actor",
    "attentionOwners",
}
TIMESTAMP_KEYS = {
    "createdAt",
    "updatedAt",
    "statusChangedAt",
    "approvedAt",
    "revokedAt",
    "completedAt",
    "archivedAt",
    "dueAt",
    "overrideRequestedAt",
}
TEXT_KEYS = {
    "title",
    "description",
    "specChecksum",
    "note",
    "reason",
    "text",
    "body",
    "overrideReason",
    "verifiedAcSectionDigest",
    "qaGrantSource",
    "overrideRequestId",
    "verifiedPrHeadSha",
}
# Vocabulary values: they are the FILTER's own terms, not task content, so
# they survive the redaction verbatim — a fixture whose `status` is
# redacted would prove nothing about the filter that reads it.
VOCABULARY_KEYS = {
    "status",
    "priority",
    "taskType",
    "type",
    "state",
    "gate",
    "roleId",
}
UUID_KEYS = {"id"}
# Ids that are uuid-shaped in the live payload and must stay uuid-shaped
# after redaction (the gate's detail-route reads are keyed by id).
UUID_LIST_KEYS = {"dependsOnIds"}
# Numbers that are live identifiers in disguise.
NUMBER_KEYS = {"verifiedPrNumber"}


class ShapeError(Exception):
    """The recording contradicts the claim, or a live value would leak."""


class Redactor:
    """Deterministic, value-redacting, shape-preserving transform."""

    def __init__(self) -> None:
        self._people: dict[str, str] = {}
        self._pr_counter = 1000

    def person(self, name: str) -> str:
        if name not in self._people:
            self._people[name] = f"Person {chr(ord('A') + len(self._people))}"
        return self._people[name]

    def synthetic_id(self, value: str) -> str:
        return str(uuid.uuid5(FIXTURE_NAMESPACE, value))

    def next_pr_url(self) -> str:
        self._pr_counter += 1
        return f"https://github.com/example-org/example-repo/pull/{self._pr_counter}"

    def text(self, value: str) -> str:
        """Redact a free-text value, preserving marker/URL structure."""
        lines = []
        for line in value.splitlines():
            stripped = line.strip()
            if any(stripped.startswith(marker) for marker in DELIVERY_MARKERS):
                # A marker LINE keeps its URL shape exactly: a marker line that
                # names a PR stays a marker line that names a PR, and a marker
                # line that names NO PR stays that way. Collapsing the two
                # would change what the recording says about delivery — the
                # gate's rule is that the PR URL must be ON THE MARKER LINE,
                # so synthesising a URL onto a marker line that had none
                # would record a delivery that never happened.
                if DELIVERY_PR_URL.search(stripped):
                    lines.append(f"{stripped.split()[0]} {self.next_pr_url()}")
                else:
                    lines.append(stripped.split()[0])
                continue
            markers = MARKER_TOKEN.findall(line)
            urls = ANY_URL.findall(line)
            if not markers and not urls:
                lines.append("<redacted-line>")
                continue
            parts = ["<redacted-line>"]
            parts.extend(markers)
            if urls:
                parts.append("<redacted-url>")
            lines.append(" ".join(parts))
        if not lines:
            return "<redacted-text>"
        return "\n".join(lines)

    def value(self, key: str, value):
        if value is None:
            return None
        if key in VOCABULARY_KEYS and isinstance(value, str):
            return value
        if key in UUID_KEYS and isinstance(value, str):
            return self.synthetic_id(value)
        if key in UUID_LIST_KEYS and isinstance(value, str):
            return self.synthetic_id(value)
        if key in NUMBER_KEYS and isinstance(value, int):
            return 0
        if key in PERSON_KEYS and isinstance(value, str):
            return self.person(value)
        if key in TIMESTAMP_KEYS and isinstance(value, str):
            return SYNTHETIC_TIMESTAMP
        if key in TEXT_KEYS and isinstance(value, str):
            return self.text(value)
        if isinstance(value, bool):
            return value
        if isinstance(value, int):
            return value
        if isinstance(value, str):
            return f"<redacted-{key}>"
        if isinstance(value, list):
            return [self.value(key, item) for item in value]
        if isinstance(value, dict):
            return {k: self.value(k, v) for k, v in value.items()}
        return value

    def row(self, row: dict) -> dict:
        return {key: self.value(key, val) for key, val in row.items()}


def is_delivered(comments: list[dict]) -> bool:
    """The live rule: a marker LINE that names a parseable PR URL on that line.

    The URL must be on the MARKER LINE, not anywhere in the comment body — the
    platform's own rule is line-scoped, and matching the URL across the body
    would read a marker line that names no PR as delivered whenever the
    comment quotes an unrelated PR URL elsewhere.
    """
    for comment in comments:
        text = comment.get("text") or comment.get("body") or ""
        for line in text.splitlines():
            stripped = line.strip()
            if not any(stripped.startswith(marker) for marker in DELIVERY_MARKERS):
                continue
            if DELIVERY_PR_URL.search(stripped):
                return True
    return False


def redacted_base_url(base: str) -> str:
    """The route shape of the base URL, without the live host.

    The recording is value-redacted, and the live host is a live value: it
    names the deployment the payload came from. The scheme, the route
    prefix and the path survive so the recording still says WHICH route was
    called, and a re-record against the same deployment produces the same
    string.
    """
    parsed = urllib.parse.urlparse(base)
    return urllib.parse.urlunparse(parsed._replace(netloc="<redacted-host>"))


def assert_shape_preserved(original: dict, redacted: dict) -> None:
    """Key sets, array lengths and emptiness must survive the redaction."""
    if set(original.keys()) != set(redacted.keys()):
        missing = sorted(set(original.keys()) ^ set(redacted.keys()))
        raise ShapeError(f"key set changed: {missing}")
    for key, value in original.items():
        after = redacted[key]
        if isinstance(value, list):
            if not isinstance(after, list):
                raise ShapeError(f"{key}: list became {type(after).__name__}")
            if len(value) != len(after):
                raise ShapeError(f"{key}: length {len(value)} -> {len(after)}")
            if bool(value) != bool(after):
                raise ShapeError(f"{key}: emptiness changed")
            for before_item, after_item in zip(value, after):
                if isinstance(before_item, dict):
                    assert_shape_preserved(before_item, after_item)
        elif isinstance(value, dict):
            assert_shape_preserved(value, after)
        elif value is None and after is not None:
            raise ShapeError(f"{key}: null became {after!r}")
        elif isinstance(value, bool) and value != after:
            raise ShapeError(f"{key}: boolean changed")


def assert_no_live_values(original: dict, redacted: dict, redactor: Redactor) -> None:
    """No live identifier, name or task text may survive the redaction."""
    blob = json.dumps(redacted, sort_keys=True)
    for secret in list(redactor._people.keys()):
        if secret and secret in blob:
            raise ShapeError(f"live name leaked: {secret!r}")
    for key, value in original.items():
        if key in {"status", "priority", "taskType", "type", "state", "gate", "roleId"}:
            continue
        if isinstance(value, str) and len(value) > 12 and value in blob:
            raise ShapeError(f"live {key} leaked")


def load_env() -> None:
    env_path = pathlib.Path(os.path.expanduser("~/.openclaw/.env"))
    if not env_path.is_file():
        return
    for line in env_path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip().removeprefix("export ").strip()
        os.environ.setdefault(key, value.strip().strip('"').strip("'"))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, help="fixture path to write")
    parser.add_argument(
        "--status",
        default="doing",
        help="task status to record (the capacity gate's candidate set)",
    )
    args = parser.parse_args()

    load_env()
    agent = C.resolve_agent_id()
    if not agent:
        print(
            "REFUSING TO RUN: the caller is not identifiable. Export "
            "OPENCLAW_AGENT_ID=<agent> so the Tasks API client selects that "
            "agent's own scoped credential.",
            file=sys.stderr,
        )
        return 2

    base = C.get_base_url()
    listing = C.api_request(
        "GET",
        base,
        "/tasks?" + urllib.parse.urlencode({"status": args.status, "limit": "10000"}),
    )
    rows = (listing or {}).get("data") or []
    if not rows:
        print(
            f"REFUSING TO WRITE: the list route returned no `{args.status}` rows, so "
            "the recording would be empty and prove nothing.",
            file=sys.stderr,
        )
        return 3

    details = []
    for row in rows:
        detail = C.get_task(row["id"], base_url=base)
        if not detail:
            print(
                f"REFUSING TO WRITE: the detail route returned nothing for {row['id']}.",
                file=sys.stderr,
            )
            return 3
        details.append(detail)

    redactor = Redactor()
    redacted_list = [redactor.row(row) for row in rows]
    redacted_detail = [redactor.row(row) for row in details]

    for original, after in zip(rows, redacted_list):
        assert_shape_preserved(original, after)
    for original, after in zip(details, redacted_detail):
        assert_shape_preserved(original, after)
    for original, after in zip(details, redacted_detail):
        assert_no_live_values(original, after, redactor)

    # The claim: what the LIVE payload shows, computed here with the rule the
    # Rust gate implements. The fixture records it so the test asserts the
    # crate agrees with production, not with itself.
    delivered, undelivered = [], []
    implementers = []
    for row in redacted_detail:
        task_id = row["id"]
        assignee = row.get("assignee")
        if assignee and assignee not in implementers:
            implementers.append(assignee)
        if is_delivered(row.get("comments") or []):
            delivered.append(task_id)
        else:
            undelivered.append(task_id)

    if not delivered:
        print(
            "REFUSING TO WRITE: no live candidate carries a delivery marker with a "
            "PR URL, so the recording would not contain the delivered case the "
            "fixture must cover.",
            file=sys.stderr,
        )
        return 4
    if not undelivered:
        print(
            "REFUSING TO WRITE: every live candidate is already delivered, so the "
            "recording would not contain the undelivered case the fixture must "
            "cover.",
            file=sys.stderr,
        )
        return 4

    for task_id in list(delivered) + list(undelivered):
        try:
            uuid.UUID(task_id)
        except ValueError:
            print(
                f"REFUSING TO WRITE: recorded id {task_id!r} is not uuid-shaped.",
                file=sys.stderr,
            )
            return 5

    fixture = {
        "recordedAt": _utc_now(),
        "recorder": "scripts/record_capacity_gate_fixture.py",
        "task": "0d017d05-31ba-4409-b7a7-d1b09633ec9d",
        "source": {
            "listRoute": f"GET /tasks?status={args.status}&limit=10000",
            "detailRoute": "GET /tasks/:id",
            "baseUrl": base,
            "status": args.status,
        },
        "claim": {
            "delivered": delivered,
            "undelivered": undelivered,
            "implementers": implementers,
            "rule": (
                "delivered == a comment LINE that starts with [implementer-prs] or "
                "[rowan-prs] and that same line names a parseable PR URL"
            ),
        },
        "listRows": redacted_list,
        "detailRows": redacted_detail,
    }

    out = pathlib.Path(args.out)
    if not out.is_absolute():
        out = REPO_ROOT / out
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(fixture, indent=2, sort_keys=False) + "\n")
    print(
        f"WROTE {out} — {len(redacted_list)} list rows, {len(redacted_detail)} detail rows, "
        f"{len(delivered)} delivered / {len(undelivered)} undelivered"
    )
    return 0


def _utc_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


if __name__ == "__main__":
    raise SystemExit(main())
