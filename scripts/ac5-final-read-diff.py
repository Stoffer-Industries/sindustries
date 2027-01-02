#!/usr/bin/env python3
"""AC5 final-read differ, body generator and body self-check.

This module is the WRITER side of the AC5 after-state read harness: it owns
the canonical marker, it writes that marker into the comment body, and it
implements the body self-check. ``scripts/ac5-final-read.sh`` is the reader
side: it asks this module for the marker (``--print-marker``), and it asks
this module to judge a body (``--self-check``). The literal marker string
therefore appears exactly once in the whole harness -- here.

History (the bug this file exists to make impossible): the marker used to be
hardcoded in BOTH the shell and this generator, and the generator never
emitted it at all. The shell's body self-check therefore could never pass and
every deadline run exited 9 ("post NOTHING"), even though the underlying read
was valid. One definition, in the component that writes the body.

Usage
-----
``ac5-final-read-diff.py --print-marker``
    Print the canonical marker. The harness reads it from here.

``ac5-final-read-diff.py --self-check <body-file> [--dry-validation]``
    Run THE body self-check against a body file. Exit 0 when the body is
    postable, exit 9 when it is not (fail-closed). The harness and the
    ``post`` mode both use this, so there is exactly one implementation.

``ac5-final-read-diff.py --exit-codes``
    Print the canonical exit-code table. This is the single place the harness
    failure modes are enumerated.

``ac5-final-read-diff.py <A.csv> <B.csv> --protocol <protocol.json> [--body-out <path>] [--dry-validation]``
    Generate the paste-ready comment body from the two snapshots. With
    ``--dry-validation`` the generated body is stamped as a dry rehearsal.
    The stamp is applied here, by the component that writes the body, so the
    body and the self-check that judges it are always composed together.

Exit codes
----------
The canonical table lives in ``EXIT_CODES`` below and nowhere else. The shell
harness reads it with ``--exit-codes`` and its own ``exit N`` statements are
asserted against it by ``tests/test_ac5_final_read.py``.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import sys
from pathlib import Path

# THE canonical marker. This is the ONE definition in the whole harness: the
# generator writes it into the body, the shell reads it back with
# --print-marker, and the self-check below looks for it. Keep the definition
# here only -- a second copy is the exact divergence this file was hardened
# against.
CANONICAL_MARKER = "AC5-24H-AFTER-STATE-READ-FINAL"

# The stamp that marks a body as a dry run (not the AC5 read).
DRY_VALIDATION_STAMP = "DRY VALIDATION"

# The banner that carries that stamp. It lives here, with the writer that
# composes the body, so a dry body is stamped AT COMPOSITION TIME. The shell
# used to stamp the body AFTER the self-check had already run, which made the
# dry path impossible to pass -- the check demanded a stamp that did not exist
# yet -- and that is the exact "exit 9 on a valid read" failure this harness
# exists to kill, surviving in the dry path.
DRY_VALIDATION_BANNER = (
    "*** DRY VALIDATION - NOT THE AC5 READ - the window was still open. DO NOT POST THIS. ***"
)

# The canonical exit-code table. Single source of truth for the harness
# failure modes (AC4). The shell harness prints it on failure and the
# contract test asserts the shell's `exit N` statements match it.
EXIT_CODES: dict[int, str] = {
    0: "ok -- the read was taken and the body is safe to post",
    3: "window -- the 24-hour window is not closed yet",
    4: "pre-flight -- the production pre-flight failed",
    5: "snapshot -- snapshot A failed",
    6: "snapshot -- snapshot B failed",
    7: "already read -- the double-read guard fired; post NOTHING",
    8: "unknown -- the read state could not be established; post NOTHING",
    9: "self-check -- the body failed its own self-check; post NOTHING",
}

PROTOCOL_FIELDS = (
    "task_id",
    "window_close",
    "deploy_ts",
    "migration_ts",
    "baseline_label",
)


def load_csv(path: str) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    with open(path, newline="") as fh:
        for row in csv.DictReader(fh):
            if not row.get("metric"):
                continue
            out[row["metric"]] = row
    return out


def as_int(row: dict[str, str], key: str) -> int:
    try:
        return int(row.get(key) or 0)
    except (TypeError, ValueError):
        return 0


def load_protocol(path: str) -> dict[str, str]:
    """Load the pinned protocol constants.

    The window close, the deploy timestamp, the migration timestamp and the
    baseline label are protocol facts, not code. They are pinned in a JSON
    file and passed in explicitly rather than being inline literals in the
    harness, so a new measurement window is a data change and never a code
    change.
    """
    try:
        data = json.loads(Path(path).read_text())
    except OSError as exc:
        raise SystemExit(f"protocol file could not be read: {path}: {exc}")
    except json.JSONDecodeError as exc:
        raise SystemExit(f"protocol file is not valid JSON: {path}: {exc}")
    missing = [f for f in PROTOCOL_FIELDS if not data.get(f)]
    if missing:
        raise SystemExit(f"protocol file {path} is missing required keys: {', '.join(missing)}")
    return data


def self_check(body_text: str, *, dry_validation: bool) -> tuple[bool, str]:
    """Judge whether a body may be posted.

    Fail-closed: any doubt means "do not post". This is the ONLY body
    self-check in the harness -- the shell calls it through --self-check and
    the `post` mode calls it before anything reaches the Tasks API, so no
    evidence can reach the task without passing this gate.
    """
    if not body_text.strip():
        return False, "the body is missing or empty"
    if CANONICAL_MARKER not in body_text:
        return (
            False,
            "the body does not carry the canonical marker "
            f"({CANONICAL_MARKER}); the double-read guard would not recognise it",
        )
    stamped = DRY_VALIDATION_STAMP in body_text
    if dry_validation and not stamped:
        return False, "a dry run must carry the DRY VALIDATION stamp"
    if not dry_validation and stamped:
        return False, "the body carries a DRY VALIDATION stamp; a dry-run body must never be posted"
    return True, "marker present, stamp state consistent with the mode"


def build_body(
    a: dict[str, dict[str, str]],
    b: dict[str, dict[str, str]],
    protocol: dict[str, str],
    *,
    dry_validation: bool = False,
) -> str:
    """Build the paste-ready comment body.

    The marker is interpolated from the single definition above, so the body
    can never drift from the marker the guard looks for. A dry body is
    stamped here, in the same call that writes it, so the stamp and the
    self-check that looks for it are always composed together.
    """
    deploy_ts = protocol["deploy_ts"]
    migration_ts = protocol["migration_ts"]
    window_close = protocol["window_close"]
    baseline_label = protocol["baseline_label"]

    lines: list[str] = []

    def p(text: str = "") -> None:
        lines.append(text)
        print(text)

    if dry_validation:
        p(DRY_VALIDATION_BANNER)
        p("")

    p(f"AC5 AFTER-STATE READ -- task {protocol['task_id']}")
    p(f"CANONICAL MARKER: {CANONICAL_MARKER}")
    p(f"deploy (process live)  : {deploy_ts}")
    p(f"schema migration       : {migration_ts}")
    p(f"window closed          : {window_close}")
    p(f"{baseline_label}")
    p("")

    old_b = b.get("oldpath_group", {})
    p("OLD PATH -- the 9-marker LIKE comment-body shape (TaskComment + \"body\" + ::text LIKE)")
    p(f"  statements now {as_int(old_b,'statements')} (baseline {as_int(old_b,'statements_baseline')})")
    p(
        f"  calls      now {as_int(old_b,'calls')} (baseline {as_int(old_b,'calls_baseline')})"
        f"  -> window delta {as_int(old_b,'calls')-as_int(old_b,'calls_baseline'):+,}"
    )
    p(
        f"  rows       now {as_int(old_b,'rows')} (baseline {as_int(old_b,'rows_baseline')})"
        f"  -> window delta {as_int(old_b,'rows')-as_int(old_b,'rows_baseline'):+,}"
    )
    p(f"  newest entry first_seen : {old_b.get('first_seen')}")
    p(f"  entries first seen AFTER the migration : {as_int(old_b,'entries_first_seen_after_deploy')}")
    p("")

    p("NAMED VARIANTS -- the three the investigation measured")
    for key in (
        "named_-6254733205028465187",
        "named_-6410103858157386613",
        "named_-1898867238951804974",
    ):
        row = b.get(key, {})
        if not row:
            p(f"  {key}: ABSENT from pg_stat_statements")
            continue
        p(
            f"  {key}: calls {as_int(row,'calls')} (baseline {as_int(row,'calls_baseline')},"
            f" delta {as_int(row,'calls')-as_int(row,'calls_baseline'):+,})"
            f"  rows {as_int(row,'rows')} (baseline {as_int(row,'rows_baseline')},"
            f" delta {as_int(row,'rows')-as_int(row,'rows_baseline'):+,})"
        )
    p("")

    p("CONTROLLED CONTRAST -- A -> B across the probe traffic")
    deltas: dict[str, tuple[int, int]] = {}
    for key in (
        "oldpath_group",
        "named_-6254733205028465187",
        "named_-6410103858157386613",
        "named_-1898867238951804974",
        "detail_7017144051629161169",
        "detail_-8559065042986088733",
        "newpath_gate",
    ):
        row_a, row_b = a.get(key, {}), b.get(key, {})
        if not row_b:
            continue
        dc = as_int(row_b, "calls") - as_int(row_a, "calls")
        dr = as_int(row_b, "rows") - as_int(row_a, "rows")
        deltas[key] = (dc, dr)
        p(f"  {key:34s} calls {dc:+,}   rows {dr:+,}")
    p("")

    old_dc, old_dr = deltas.get("oldpath_group", (0, 0))
    np_dc, np_dr = deltas.get("newpath_gate", (0, 0))
    det_dc, _ = deltas.get("detail_7017144051629161169", (0, 0))
    after_deploy = as_int(old_b, "entries_first_seen_after_deploy")
    win_c = as_int(old_b, "calls") - as_int(old_b, "calls_baseline")
    win_r = as_int(old_b, "rows") - as_int(old_b, "rows_baseline")

    checks = [
        ("old-shape group made ZERO calls over the window", win_c == 0, f"window delta {win_c:+}"),
        ("old-shape group returned ZERO rows over the window", win_r == 0, f"window delta {win_r:+}"),
        (
            "no old-shape statement first seen after the migration",
            after_deploy == 0,
            f"{after_deploy} entries",
        ),
        (
            "controlled contrast: old-shape moved 0 calls across the probe traffic",
            old_dc == 0,
            f"{old_dc:+}",
        ),
        (
            "controlled contrast: the traffic still arrives (new gate query moved)",
            np_dc > 0,
            f"new gate {np_dc:+} calls / {np_dr:+} rows",
        ),
    ]
    p("AC5 CHECKS")
    ok = True
    for label, passed, evidence in checks:
        ok = ok and passed
        p(f"  [{'PASS' if passed else 'FAIL'}] {label}  ({evidence})")
    p("")
    verdict = "AC5 SATISFIED" if ok else "AC5 NOT SATISFIED"
    p(f"VERDICT: {verdict}")
    if det_dc:
        p(f"NOTE: the single-task detail path moved {det_dc:+} calls in the same interval --")
        p("      that is the remaining comment-body egress, NOT the removed bulk list join.")
    p("")

    p("=" * 78)
    p("PASTE-READY COMMENT BODY")
    p("=" * 78)
    stamp_block = ""
    if dry_validation:
        stamp_block = f"{DRY_VALIDATION_BANNER}\n\n"
    comment_body = f"""{stamp_block}[ac5-measurement] FINAL 24-hour after-state read -- window closed at {window_close}.
{CANONICAL_MARKER}

INSTRUMENT: read-only production Neon, via the established helper and the established three-part
filter (`TaskComment` + `"body"` + `::text LIKE`). One command, snapshot A -> controlled contrast ->
snapshot B, baselines carried in the SQL so the deltas are computed from the same reading that
produced the counters.

OLD PATH (the removed 9-marker LIKE comment-body shape):
  statements {as_int(old_b,'statements')} / calls {as_int(old_b,'calls')} / rows {as_int(old_b,'rows')}
  window delta vs the {as_int(old_b,'calls_baseline')} / {as_int(old_b,'rows_baseline')} baseline: {win_c:+} calls / {win_r:+} rows
  newest entry first_seen {old_b.get('first_seen')}; entries first seen after the {migration_ts} migration: {after_deploy}

NAMED VARIANTS (the three the investigation measured):
  -6254733205028465187  {as_int(b.get('named_-6254733205028465187',{}),'calls')} calls / {as_int(b.get('named_-6254733205028465187',{}),'rows')} rows
  -6410103858157386613  {as_int(b.get('named_-6410103858157386613',{}),'calls')} calls / {as_int(b.get('named_-6410103858157386613',{}),'rows')} rows
  -1898867238951804974  {as_int(b.get('named_-1898867238951804974',{}),'calls')} calls / {as_int(b.get('named_-1898867238951804974',{}),'rows')} rows

CONTROLLED CONTRAST (A -> B across the probe traffic): old-shape {old_dc:+} calls / {old_dr:+} rows;
new Postgres-side gate query {np_dc:+} calls / {np_dr:+} rows; single-task detail path {det_dc:+} calls.

VERDICT: {verdict}. The traffic that used to carry the comment bodies still arrives; the query
that carried the bodies does not run. No AC checkbox touched -- that gate is the reviewer's."""
    p(comment_body)
    return comment_body


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--print-marker", action="store_true", help="print the canonical marker and exit")
    parser.add_argument("--exit-codes", action="store_true", help="print the canonical exit-code table")
    parser.add_argument("--self-check", metavar="BODY_FILE", help="run THE body self-check against a body file")
    parser.add_argument("--dry-validation", action="store_true", help="the body under test is a dry-run body")
    parser.add_argument("--protocol", metavar="PROTOCOL_JSON", help="pinned protocol constants")
    parser.add_argument("--body-out", metavar="PATH", help="where to write the generated body")
    parser.add_argument("csv", nargs="*", help="<A.csv> <B.csv>")
    args = parser.parse_args(argv)

    if args.print_marker:
        print(CANONICAL_MARKER)
        return 0

    if args.exit_codes:
        for code, meaning in sorted(EXIT_CODES.items()):
            print(f"{code}  {meaning}")
        return 0

    if args.self_check:
        try:
            body = Path(args.self_check).read_text()
        except OSError as exc:
            print(f"BODY CHECK FAILED: the body could not be read ({exc}). Post NOTHING.")
            return 9
        ok, reason = self_check(body, dry_validation=args.dry_validation)
        if not ok:
            print(f"BODY CHECK FAILED: {reason}. Post NOTHING.")
            return 9
        print(f"body checks passed ({reason}).")
        return 0

    if len(args.csv) != 2:
        parser.error("expected <A.csv> <B.csv> (or one of the --print-marker/--exit-codes/--self-check modes)")

    protocol_path = args.protocol or str(Path(__file__).resolve().parent / "ac5-final-read-protocol.json")
    protocol = load_protocol(protocol_path)
    body = build_body(
        load_csv(args.csv[0]),
        load_csv(args.csv[1]),
        protocol,
        dry_validation=args.dry_validation,
    )

    if args.body_out:
        out = Path(args.body_out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(body + "\n")

    return 0


if __name__ == "__main__":
    sys.exit(main())
