#!/usr/bin/env python3
"""Fill §3.3 of the Neon egress measurement record from a read's --json output.

The record's cells are never hand-typed: this tool writes the §3.3 rows and
the per-bucket series blocks from the read's own JSON output and from the
task-write count file, so the numbers, the series and the count cannot drift
from the reads that produced them.

Usage:
  python3 scripts/fill_record.py <read.json> <doc.md> <out.md> <taskwrites.json>
                                 [--row before|after] [--allow-lag-mismatch]
                                 [--projection-admissibility <artifact.json>]

`--row after` fills the After row (used for the after-window read, after the
deploy). For that row the count's lag must MATCH the lag the before-row
records, so the two write-mix snapshots are like-for-like; a mismatch is
refused unless `--allow-lag-mismatch` is passed, in which case BOTH lags are
written next to their counts.

Series blocks: each series row in §3.3 names its own fenced JSON block (in
the row's Contents cell) and that block is anchored in the document by an
HTML comment `<!-- series-block: <name> -->`. The fill writes the series
into the block belonging to the row it is filling, and into NO other block -
the before-window's witness is never overwritten by the after-window's read.

It refuses to write anything unless every assertion holds:
  * the read succeeded (window/buckets present)
  * series length == buckets
  * sum(series.public_network_transfer_bytes) == public_network_transfer_bytes
  * first timeframe_start == window.from
  * last timeframe_end == window.to
  * dropped_partial_tail == 0
  * the read's window IS the ruled window -- the ruled window lives in ONE
    authoritative place (a fenced JSON block anchored
    `<!-- ruled-window: <name> -->`), never in a table cell the fill
    rewrites, and the fill compares the read against THAT place
  * for the AFTER row the window is DERIVED from the recorded deploy
    instant in the `ruled-window: after` block (never from the read): a
    read that does not cover exactly the derived window is REFUSED -- A's
    own read included, so before = after can never be recorded -- and the
    row's boundaries are written from the derivation
  * a read whose window is not the ruled window is REFUSED, unless the
    re-anchor to the named fallback is explicitly declared in the same
    block (the fallback window, the delay and the confound) -- and then the
    re-anchor is recorded in the same 3.3 row: the row's boundaries cell
    carries the fallback's boundaries and the row says it is no longer the
    ruled window
  * the doc carries one series row per window, each naming its own block
  * the block belonging to the row being filled is the PENDING placeholder
  * the block belonging to the OTHER row is left alone (before: still
    PENDING; after: already filled)
  * for the after row, a projection-admissibility artifact exists for the
    exact same 24-hour window, all 24 hourly rows are admissible, every hour
    has at least one completed queue pass, and every omission count is zero
  * the task-write count file exists, and its window == the read's window
  * for the AFTER row the PER-HOUR PROJECTION-OMISSION INSTRUMENT certifies
    the window: every hour of the derived window is instrumented (at least
    one projection lane reported for it) and clean (every lane that reported
    carried no omission).  An hour with an omission is refused, because an
    omission hour's Neon egress is smaller than the change's real traffic
    and the hours-normalised ratio would read it as a BIGGER reduction; an
    hour with no coverage is refused too, because an unmeasured hour cannot
    be shown to have been clean.  The rule and the ledger path live in the
    document's `instrument-rule: after` block, never in a flag
  * the count file carries a parseable `measured_at` (the snapshot instant)
  * the lag (measured_at - window close) is NOT negative
  * after filling, NO cell of the filled row is still pending
  * after filling, the written block really carries the series (re-read from
    the written document) - the tool refuses to report success it did not
    achieve
"""

import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

THIN = " "  # the doc's digit-grouping space

# The cell's own lag marker, e.g. "as-of 2026-12-10T18:34:22Z, +10 h 34 m after close"
LAG_RE = re.compile(
    r"as-of (?P<instant>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z), "
    r"\+(?P<h>\d+) h (?P<m>\d+) m(?: (?P<s>\d+) s)? after close"
)

# The series row's Contents cell names its block in backticks.
BLOCK_NAME_RE = re.compile(r"`(?P<name>[a-z0-9-]+-series)`")

# The document anchor that binds a block to a name.
ANCHOR_RE = re.compile(r"<!--\s*series-block:\s*(?P<name>[a-z0-9-]+)\s*-->")

# The document anchor that binds the AUTHORITATIVE ruled window to a row.
RULED_ANCHOR_RE = re.compile(
    r"(?m)^<!--\s*ruled-window:\s*(?P<name>before|after)\s*-->\s*$"
)
PROJECTION_ADMISSIBILITY_ANCHOR_RE = re.compile(
    r"(?m)^<!--\s*projection-admissibility:\s*after\s*-->\s*$"
)

# The per-hour projection-omission instrument (task f597a4a3, AC1).
#
# The rule lives in ONE authoritative place -- a fenced JSON block anchored
# `<!-- instrument-rule: after -->` -- and the fill reads the ledger path from
# THERE: never from a flag, never from a cell the fill rewrites.  A guard
# that takes its input from a place the operator can change after the read
# is not a guard.
INSTRUMENT_RULE_ANCHOR_RE = re.compile(
    r"(?m)^<!--\s*instrument-rule:\s*(?P<name>after)\s*-->\s*$"
)

# The block the instrument's RESULTS are written into.  It is a different
# block from the rule: the rule is fixed in advance and is never rewritten,
# the result is this fill's output.
INSTRUMENT_RESULT_ANCHOR_RE = re.compile(
    r"(?m)^<!--\s*instrument-result:\s*(?P<name>after)\s*-->\s*$"
)

FENCE_RE = re.compile(r"```json\n(?P<body>.*?)\n```", re.S)

SERIES_ROW_PREFIX = {
    "before": "| Before-window per-bucket series",
    "after": "| After-window per-bucket series",
}

# The after window's DERIVATION is fixed in advance by the doc (§3.0 reason 2,
# §3.1 step 3, §3.3): 24 h after the change's first live traffic, 24 h long,
# on the hour grid the read tool enforces.  The 'derive' object in the
# 'ruled-window: after' block STATES those values and the tool ENFORCES them
# -- the same shape as the before row's fixed fallback set: the derivation can
# be USED, never CHOSEN, after the fact.
AFTER_WINDOW_ALIGN = "hour"
AFTER_WINDOW_START_OFFSET_HOURS = 24.0
AFTER_WINDOW_LENGTH_HOURS = 24.0


def group(n: int) -> str:
    return f"{n:,}".replace(",", THIN)


def fmt_bytes(n: int) -> str:
    return f"{group(n)} B"


def fail(msg: str) -> None:
    print(f"REFUSING TO WRITE: {msg}", file=sys.stderr)
    sys.exit(1)


def parse_ts(ts: str) -> datetime:
    return datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def fmt_ts(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def fmt_lag(seconds: int) -> str:
    sign = "+" if seconds >= 0 else "-"
    seconds = abs(int(seconds))
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    out = f"{sign}{h} h {m} m"
    if s:
        out += f" {s} s"
    return out


def lag_seconds_of(cell: str):
    """The lag a cell records, in seconds, or None if the cell carries none."""
    m = LAG_RE.search(cell)
    if not m:
        return None
    return (
        int(m.group("h")) * 3600
        + int(m.group("m")) * 60
        + int(m.group("s") or 0)
    )


def build_writes_cell(count: int, instant: str, lag: int, note: str = "") -> str:
    parts = [
        f"{count} tasks touched (lower bound)",
        "distinct task rows whose last write fell in the window; rows written in "
        "the window and written again after it closed are omitted",
        f"as-of {instant}, {fmt_lag(lag)} after close",
    ]
    cell = " — ".join(parts)
    if note:
        cell = f"{cell} — {note}"
    return cell


def row_cells(doc: str, prefix: str):
    rows = [ln for ln in doc.splitlines() if ln.startswith(prefix)]
    if len(rows) != 1:
        fail(f"expected exactly 1 '{prefix}' row, found {len(rows)}")
    cells = [c.strip() for c in rows[0].strip().strip("|").split(" | ")]
    if len(cells) != 6:
        fail(f"the {prefix!r} row has {len(cells)} cells, expected 6")
    return rows[0], cells


def confound_row(doc: str, prefix: str):
    """A 3-cell §3.3 row (the deploy gap, the separation): its text and cells."""
    rows = [ln for ln in doc.splitlines() if ln.startswith(prefix)]
    if len(rows) != 1:
        fail(f"expected exactly 1 '{prefix}' row, found {len(rows)}")
    cells = [c.strip() for c in rows[0].strip().strip("|").split(" | ")]
    if len(cells) != 3:
        fail(f"the {prefix!r} row has {len(cells)} cells, expected 3")
    return rows[0], cells


def series_row(doc: str, window: str):
    """The series row for one window: its text, its cells and its block name."""
    prefix = SERIES_ROW_PREFIX[window]
    rows = [ln for ln in doc.splitlines() if ln.startswith(prefix)]
    if len(rows) != 1:
        fail(f"expected exactly 1 '{prefix}' series row, found {len(rows)}")
    cells = [c.strip() for c in rows[0].strip().strip("|").split(" | ")]
    if len(cells) != 4:
        fail(f"the {prefix!r} series row has {len(cells)} cells, expected 4")
    m = BLOCK_NAME_RE.search(cells[3])
    if not m:
        fail(
            f"the {prefix!r} series row's Contents cell names no block "
            f"(expected a backticked `<name>-series`): {cells[3]}"
        )
    return rows[0], cells, m.group("name")


def block_span(doc: str, name: str):
    """The span of the fenced JSON block anchored to `name`."""
    anchors = [a for a in ANCHOR_RE.finditer(doc) if a.group("name") == name]
    if len(anchors) != 1:
        fail(f"expected exactly 1 '<!-- series-block: {name} -->' anchor, found {len(anchors)}")
    anchor = anchors[0]
    fences = [f for f in FENCE_RE.finditer(doc) if f.start() > anchor.end()]
    if not fences:
        fail(f"no fenced JSON block follows the 'series-block: {name}' anchor")
    return fences[0]


def is_pending(body: str) -> bool:
    return '"status": "PENDING"' in body


def ruled_block(doc: str, name: str):
    """The authoritative ruled window for one row, read from the document.

    The ruled window lives in ONE place -- a fenced JSON block anchored
    `<!-- ruled-window: <name> -->` -- and never in a table cell the fill
    rewrites.  Returns None when the document rules no window for that row.
    """
    anchors = [a for a in RULED_ANCHOR_RE.finditer(doc) if a.group("name") == name]
    if len(anchors) > 1:
        fail(
            f"expected at most 1 '<!-- ruled-window: {name} -->' anchor, "
            f"found {len(anchors)}"
        )
    if not anchors:
        return None
    anchor = anchors[0]
    fences = [f for f in FENCE_RE.finditer(doc) if f.start() > anchor.end()]
    if not fences:
        fail(f"no fenced JSON block follows the 'ruled-window: {name}' anchor")
    try:
        body = json.loads(fences[0].group("body"))
    except Exception as exc:  # noqa: BLE001
        fail(f"the 'ruled-window: {name}' block is not valid JSON: {exc}")
    if not isinstance(body, dict):
        fail(f"the 'ruled-window: {name}' block is not an object")
    return body


def projection_admissibility_span(doc: str):
    """The fenced JSON evidence block for the after-window queue instrument."""
    anchors = list(PROJECTION_ADMISSIBILITY_ANCHOR_RE.finditer(doc))
    if len(anchors) != 1:
        fail(
            "expected exactly 1 '<!-- projection-admissibility: after -->' "
            f"anchor, found {len(anchors)}"
        )
    fences = [f for f in FENCE_RE.finditer(doc) if f.start() > anchors[0].end()]
    if not fences:
        fail("no fenced JSON block follows the projection-admissibility anchor")
    return fences[0]


def validate_projection_admissibility(artifact: dict, window_from: str, window_to: str):
    """Refuse any after-window artifact that could hide a blind queue hour."""
    if not isinstance(artifact, dict):
        fail("the projection-admissibility artifact is not an object")
    window = artifact.get("window") or {}
    if window.get("from") != window_from or window.get("to") != window_to:
        fail(
            "the projection-admissibility artifact covers "
            f"{window.get('from')} -> {window.get('to')}, expected "
            f"{window_from} -> {window_to}"
        )
    hours = artifact.get("hours")
    if not isinstance(hours, list) or len(hours) != 24:
        fail("the projection-admissibility artifact must carry exactly 24 hourly rows")
    if artifact.get("admissible") is not True:
        fail(
            "the projection-admissibility artifact marks the after window inadmissible: "
            + "; ".join(str(reason) for reason in (artifact.get("reasons") or []))
        )
    if artifact.get("omissionCountTotal") != 0:
        fail(
            "the projection-admissibility artifact carries a non-zero omission total: "
            f"{artifact.get('omissionCountTotal')}"
        )
    for index, hour in enumerate(hours):
        if not isinstance(hour, dict) or hour.get("admissible") is not True:
            fail(f"projection-admissibility hour {index} is not admissible")
        if hour.get("maxOmissionCount") != 0:
            fail(
                f"projection-admissibility hour {index} has max omission count "
                f"{hour.get('maxOmissionCount')}"
            )
        if not isinstance(hour.get("completedRuns"), int) or hour["completedRuns"] < 1:
            fail(f"projection-admissibility hour {index} has no completed queue pass")
    return hours
def anchored_block(doc: str, pattern, name: str, label: str):
    """The fenced JSON block anchored to `label`, and its span in the doc."""
    anchors = [a for a in pattern.finditer(doc) if a.group("name") == name]
    if len(anchors) != 1:
        fail(f"expected exactly 1 '{label}' anchor, found {len(anchors)}")
    fences = [f for f in FENCE_RE.finditer(doc) if f.start() > anchors[0].end()]
    if not fences:
        fail(f"no fenced JSON block follows the '{label}' anchor")
    return fences[0]


def instrument_rule(doc: str) -> dict:
    """The instrument's rule and ledger path, read from the document.

    The rule is fixed in advance, in the one place the fill reads it from,
    so the instrument cannot be pointed at another file -- or at another set
    of hours -- after the read.
    """
    fence = anchored_block(doc, INSTRUMENT_RULE_ANCHOR_RE, "after", "instrument-rule: after")
    try:
        body = json.loads(fence.group("body"))
    except Exception as exc:  # noqa: BLE001
        fail(f"the 'instrument-rule: after' block is not valid JSON: {exc}")
    if not isinstance(body, dict):
        fail("the 'instrument-rule: after' block is not an object")
    ledger = body.get("ledger")
    if not ledger or not isinstance(ledger, str):
        fail(
            "the 'instrument-rule: after' block names no ledger -- the "
            "instrument's ledger path must be fixed in advance, in the one "
            "place the fill reads it from"
        )
    return body


def read_omission_ledger(path: str) -> list[dict]:
    """The ledger's lines: one pass's omission count each."""
    if not os.path.exists(path):
        fail(
            f"the instrument ledger {path} does not exist -- the after window "
            "cannot be certified without the per-hour instrument, and an "
            "ABSENT ledger is not a clean run: it is an UNMEASURED one"
        )
    entries = []
    with open(path, encoding="utf-8") as handle:
        for number, raw in enumerate(handle, start=1):
            raw = raw.strip()
            if not raw:
                continue
            try:
                entry = json.loads(raw)
            except Exception as exc:  # noqa: BLE001
                fail(f"the instrument ledger's line {number} is not valid JSON: {exc}")
            if not isinstance(entry, dict):
                fail(f"the instrument ledger's line {number} is not an object")
            entries.append(entry)
    return entries


def instrument_hours(entries: list[dict], window_from: str, window_to: str) -> list[dict]:
    """The per-hour maximum omission count across the projection lanes.

    An hour's value is the MAXIMUM over the lanes that reported in it: the
    lanes are the same traffic seen from different angles, so one lane's
    omission is every lane's omission for that task.  An hour no lane
    reported is UNCOVERED -- and uncovered is not clean.
    """
    start = parse_ts(window_from)
    end = parse_ts(window_to)
    hours: list[datetime] = []
    cursor = start
    while cursor < end:
        hours.append(cursor)
        cursor = cursor + timedelta(hours=1)
    rows = {
        hour: {
            "hour": fmt_ts(hour),
            "max_omission_count": 0,
            "lanes_reporting": [],
            "passes": 0,
            "covered": False,
        }
        for hour in hours
    }
    for entry in entries:
        if not entry.get("projection"):
            # A lane that did not run on the projection reads MORE bytes, so
            # its zero is not evidence of a clean hour.
            continue
        instant = entry.get("recorded_at")
        if not isinstance(instant, str):
            fail(
                "the instrument ledger carries a line with no 'recorded_at' -- "
                "every line must say when the pass ran, because the hour the "
                "line belongs to is what the instrument measures"
            )
        try:
            recorded = parse_ts(instant)
        except Exception as exc:  # noqa: BLE001
            fail(
                f"the instrument ledger's 'recorded_at' ({instant!r}) is not a "
                f"UTC timestamp: {exc}"
            )
        count = entry.get("omission_count")
        if not isinstance(count, int) or isinstance(count, bool) or count < 0:
            fail(f"the instrument ledger carries an 'omission_count' that is not a count: {count!r}")
        hour = recorded.replace(minute=0, second=0, microsecond=0)
        row = rows.get(hour)
        if row is None:
            continue
        row["covered"] = True
        row["passes"] += 1
        row["max_omission_count"] = max(row["max_omission_count"], count)
        lane = entry.get("lane")
        if isinstance(lane, str) and lane and lane not in row["lanes_reporting"]:
            row["lanes_reporting"].append(lane)
    return [rows[hour] for hour in hours]


def allowed_fallbacks(ruled: dict, name: str):
    """The fallback windows fixed IN ADVANCE in the ruled-window block.

    The fallback set is named now, so it cannot be chosen after the fact --
    and the tool enforces WHICH one, not only that one is declared.  Returns
    a list of (from, to, delay_hours) tuples.  Fails closed when the block
    names no set: a re-anchor to a window nobody named before the read is
    not a fallback, it is a window chosen after the fact.
    """
    raw = ruled.get("fallbacks")
    if raw is None:
        fail(
            f"the 'ruled-window: {name}' block carries no 'fallbacks' list -- the "
            "fallback set was never fixed in advance, so NO re-anchor is permitted: "
            "the fallback windows must be named in the ruled-window block before "
            "the read, not chosen after it"
        )
    if not isinstance(raw, list) or not raw:
        fail(
            f"the 'ruled-window: {name}' block's 'fallbacks' list is empty or is not "
            "a list -- no re-anchor is permitted"
        )
    out = []
    for idx, entry in enumerate(raw, start=1):
        if not isinstance(entry, dict):
            fail(
                f"fallback #{idx} in the 'ruled-window: {name}' block is not an object"
            )
        win = entry.get("window") or {}
        frm, to = win.get("from"), win.get("to")
        if not frm or not to:
            fail(
                f"fallback #{idx} in the 'ruled-window: {name}' block names no window"
            )
        delay = entry.get("delay_hours")
        if delay in (None, ""):
            fail(
                f"fallback #{idx} in the 'ruled-window: {name}' block carries no "
                "delay_hours -- each fallback owns its own delay"
            )
        out.append((frm, to, delay))
    return out


def _delay_text(delay) -> str:
    """The delay as the record writes it: a signed shift from the ruled window."""
    try:
        num = float(delay)
    except (TypeError, ValueError):
        return str(delay)
    if num < 0:
        return f"{-num:g} h earlier than the ruled window"
    return f"+{num:g} h delay"


def effective_window(ruled: dict, name: str):
    """The window the read must cover: the ruled one, or the declared
    re-anchor's.  Returns (from, to, reanchor|None)."""
    ruled_win = ruled.get("ruled") or {}
    frm, to = ruled_win.get("from"), ruled_win.get("to")
    if not frm or not to:
        fail(f"the 'ruled-window: {name}' block carries no ruled window (from/to)")
    reanchor = ruled.get("reanchor")
    if not reanchor:
        return frm, to, None
    win = reanchor.get("window") or {}
    a_from, a_to = win.get("from"), win.get("to")
    if not a_from or not a_to:
        fail(
            f"the declared re-anchor in the 'ruled-window: {name}' block names no window"
        )
    # The re-anchor door is reachable ONLY from a clamp: the history's lower
    # bound truncated the read, so the window is not the ruled one.  A
    # publication-lag shortfall keeps the window identical, and the tool says
    # "do NOT re-anchor" in that branch -- so a declaration that names any
    # other cause is refused here, and the doc must not offer the door.
    cause = str(reanchor.get("cause") or "").strip().upper()
    if cause != "CLAMP":
        if cause == "PUBLICATION LAG":
            fail(
                "the declared re-anchor names the cause 'PUBLICATION LAG' -- a "
                "publication-lag shortfall must NEVER re-anchor: re-read the SAME "
                "window later, keeping the window identical, and refuse to write"
            )
        fail(
            "the declared re-anchor must name its cause, and the only cause the "
            "re-anchor path is reachable from is 'CLAMP' (the history's lower "
            f"bound truncated the read). The declaration names {cause!r}."
        )
    if (a_from, a_to) == (frm, to):
        fail(
            "the declared re-anchor names the ruled window itself -- that is not "
            "a re-anchor"
        )
    # The fallback set is fixed in advance, in this same block: the
    # declaration may select one of the windows the doc already names, and
    # nothing else.  A declaration naming an arbitrary window is refused --
    # otherwise the fallback could still be chosen after the fact, one
    # vocabulary-approved word away.
    allowed = allowed_fallbacks(ruled, name)
    match = None
    for (f_from, f_to, f_delay) in allowed:
        if (f_from, f_to) == (a_from, a_to):
            match = (f_from, f_to, f_delay)
            break
    if match is None:
        allowed_txt = ", ".join(f"{f} -> {t}" for (f, t, _) in allowed)
        fail(
            f"the declared re-anchor names a window the 'ruled-window: {name}' block "
            f"does not list: {a_from} -> {a_to}. The fallback set was fixed in "
            f"advance; the allowed fallback windows are: {allowed_txt}. A re-anchor "
            "to any other window is refused."
        )
    if reanchor.get("delay_hours") in (None, ""):
        fail(
            f"the declared re-anchor in the 'ruled-window: {name}' block carries no "
            "delay_hours -- the re-anchor's delay must be recorded"
        )
    # The delay is the window's OWN: the signed start-to-start shift from the
    # ruled window.  It is not an operator's number to write by hand.
    try:
        declared_delay = float(reanchor.get("delay_hours"))
        tier_delay = float(match[2])
    except (TypeError, ValueError):
        fail(
            "the declared re-anchor's delay_hours must be a number -- it is the "
            "fallback window's own signed shift from the ruled window"
        )
    if declared_delay != tier_delay:
        fail(
            f"the declared re-anchor's delay_hours ({reanchor.get('delay_hours')}) is "
            f"not the delay that window owns ({match[2]}) -- the delay is the "
            "fallback's own signed start-to-start shift and must not be written by "
            "hand"
        )
    # The delay is DERIVED, not cross-checked.  The tool holds both windows
    # that define the shift, so it COMPUTES the signed start-to-start shift
    # and requires every hand-written copy of it to equal that computation.
    # Comparing two operator-written numbers only proves they agree with
    # each other: a delay that is wrong in both places -- a flipped sign, a
    # window that moved under a delay that stayed, an inflated figure --
    # would otherwise be written into the record as if it were the window's
    # own.  The cell the fill writes names both windows, so the falsehood is
    # visible to a reader; the tool wrote it, and the tool is what the
    # record's claims rest on.
    try:
        actual_seconds = int((parse_ts(a_from) - parse_ts(frm)).total_seconds())
    except (TypeError, ValueError):
        fail(
            f"the ruled window ({frm} -> {to}) and the declared re-anchor's window "
            f"({a_from} -> {a_to}) are not both UTC instants "
            "(YYYY-MM-DDTHH:MM:SSZ) -- the delay is the signed start-to-start "
            "shift between the two windows, so a window that cannot be read "
            "makes the delay underivable"
        )
    actual_delay = actual_seconds / 3600.0
    if (abs(declared_delay - actual_delay) > 1e-9
            or abs(tier_delay - actual_delay) > 1e-9):
        fail(
            f"the re-anchor's delay_hours is not the shift its own window owns: "
            f"{a_from} -> {a_to} sits {actual_delay:+g} h from the ruled window "
            f"{frm} -> {to}, but the declaration says {declared_delay:+g} h and the "
            f"block's fallback entry says {tier_delay:+g} h -- the delay is DERIVED "
            "from the two windows, not written by hand, and two copies agreeing "
            "with each other prove nothing about either"
        )
    if not reanchor.get("confound"):
        fail(
            f"the declared re-anchor in the 'ruled-window: {name}' block carries no "
            "confound -- the re-anchor's confound must be recorded"
        )
    return a_from, a_to, reanchor


def floor_hour(dt: datetime) -> datetime:
    """The hour grid the read tool enforces, floored -- never ceiled."""
    return dt.replace(minute=0, second=0, microsecond=0)


def derived_window(ruled: dict, name: str, before_close: str | None = None):
    """The window DERIVED from a recorded fact: the deploy instant.

    The after window cannot be ruled in advance -- it depends on the change's
    first live traffic, which is not knowable at record time -- so it is
    DERIVED from that instant, recorded in the ruled-window block.  The fill
    compares the read against the DERIVED window and writes the row's
    boundaries from it, so a read that supplies its own window (A's own read,
    say) is refused and before = after can never be recorded.

    The derivation is FIXED by the doc and ENFORCED here: the block states the
    alignment, the offset and the length, and this function refuses anything
    else.  The instant is bounded by the before window's close, so a mistyped
    instant cannot reproduce the before window as the after window.

    Returns (from, to, note, floored_instant, deploy_gap_seconds,
    exact_gap_seconds).  The gap is measured from the FLOORED instant (so the
    window's start and the gap cannot disagree); the exact gap is the same
    distance measured from the RECORDED instant, so the cell that reports the
    gap can state both and cannot understate its own definition.
    """
    derive = ruled.get("derive")
    if not isinstance(derive, dict):
        fail(
            f"the 'ruled-window: {name}' block carries no 'derive' object -- the "
            "window is derived from the recorded deploy instant, and the "
            "derivation (the offset and the window length) must be stated in the "
            "block, never chosen at read time"
        )
    align = derive.get("align")
    if align != AFTER_WINDOW_ALIGN:
        fail(
            f"the 'ruled-window: {name}' block's derivation does not state the "
            f"alignment {AFTER_WINDOW_ALIGN!r} (it states {align!r}) -- the derived "
            "window must land on the measurement grid the read tool enforces, so "
            "the alignment is stated in the block and the tool floors the instant "
            "itself. A window no read can satisfy is a defect, not a missing "
            "assertion about it"
        )
    instant = ruled.get("deploy_instant")
    if instant in (None, "", "PENDING"):
        fail(
            f"the 'ruled-window: {name}' block carries no recorded 'deploy_instant' "
            "-- the window is DERIVED from the change's first live traffic, and "
            "that instant is not knowable at record time: it is recorded at deploy "
            "time, in this block, before the after read. Until it is recorded no "
            "read can be accepted on this row, because a window taken from the "
            "read it is supposed to check is the circularity the before-row's "
            "guard closed."
        )
    try:
        deploy = parse_ts(str(instant))
    except ValueError:
        fail(
            f"the 'ruled-window: {name}' block's deploy_instant is not a UTC "
            f"instant (YYYY-MM-DDTHH:MM:SSZ): {instant!r}"
        )
    try:
        offset = float(derive.get("start_offset_hours"))
        length = float(derive.get("length_hours"))
    except (TypeError, ValueError):
        fail(
            f"the 'ruled-window: {name}' block's derivation must carry a numeric "
            "'start_offset_hours' and 'length_hours'"
        )
    if (
        offset != AFTER_WINDOW_START_OFFSET_HOURS
        or length != AFTER_WINDOW_LENGTH_HOURS
    ):
        fail(
            f"the 'ruled-window: {name}' block's derivation is "
            f"(+{offset:g} h, {length:g} h long), but the doc fixes the after "
            f"window at (+{AFTER_WINDOW_START_OFFSET_HOURS:g} h, "
            f"{AFTER_WINDOW_LENGTH_HOURS:g} h long) -- the derivation is stated in "
            "the block and enforced by the tool, so the block is not a place to "
            "re-choose the window after the fact"
        )
    # The recorded instant keeps exactly what the deploy's own record says; the
    # WINDOW lands on the grid by construction (floor, never ceil: the window
    # stays wholly post-change).
    floored = floor_hour(deploy)
    start = floored + timedelta(hours=offset)
    end = start + timedelta(hours=length)
    # ASSERT the alignment, do not merely produce it.
    if start.minute or start.second or end.minute or end.second:
        fail(
            f"the derived window ({fmt_ts(start)} -> {fmt_ts(end)}) is not on the "
            f"{AFTER_WINDOW_ALIGN} grid the read tool enforces -- a misaligned "
            "window is reported by the read tool as its own cause and never as a "
            "clamp, so no read can satisfy it"
        )
    deploy_gap = None
    exact_gap = None
    if before_close is not None:
        # The close comes from the DOCUMENT (the before row's own authority),
        # so it is a string from outside the tool and can be malformed.  Every
        # refusal this tool states asserts its own "REFUSING TO WRITE:" prefix,
        # never a bare exit code -- a traceback is a contract breach, not a
        # refusal.  So the parse is guarded exactly like the deploy-instant
        # parse above: a malformed close is REFUSED, with the reason.
        try:
            close = parse_ts(str(before_close))
        except (TypeError, ValueError):
            fail(
                f"the before-window's close ({before_close}) is not a UTC instant "
                "(YYYY-MM-DDTHH:MM:SSZ) -- the deploy gap is measured from that "
                "close, so a close that cannot be read makes the gap "
                "unmeasurable; the before row's own authority must carry a "
                "readable instant"
            )
        # The close is measured against on the SAME grid the read tool
        # enforces.  A close off the grid makes the gap unmeasurable: the
        # floored instant can then fall BEFORE the close and the gap goes
        # negative, which is not a distance.  Refused here, with the reason,
        # rather than written as a negative lag.
        if close.minute or close.second:
            fail(
                f"the before-window's close ({before_close}) is not on the "
                f"{AFTER_WINDOW_ALIGN} grid the read tool enforces -- the deploy "
                "gap is measured from that close, and a close off the grid "
                "makes the gap unmeasurable (it can go negative)"
            )
        # The recorded instant must be STRICTLY after the before window's close.
        if deploy <= close:
            fail(
                f"the recorded deploy instant ({instant}) is not strictly after "
                f"the before-window's close ({before_close}) -- a deploy at or "
                "before the before window's close means the before window is "
                "contaminated and the record is void; the deploy lands after the "
                "before-window's read by the record's own order of operations"
            )
        # Stated independently of the offset, so it survives a changed derivation.
        if start < close:
            fail(
                f"the derived window's start ({fmt_ts(start)}) is before the "
                f"before-window's close ({before_close}) -- every bucket of the "
                "after window must be wholly post-change"
            )
        deploy_gap = int((floored - close).total_seconds())
        # Belt and braces: with the close on the grid the gap cannot be
        # negative, and the tool says so rather than writing it.
        if deploy_gap < 0:
            fail(
                f"the deploy gap is negative ({fmt_lag(deploy_gap)}) -- the "
                f"before-window's close ({before_close}) is after the floored "
                f"deploy instant ({fmt_ts(floored)}); the gap is the distance "
                "from the close to the change's first live traffic and cannot "
                "be negative"
            )
        # The SAME distance, measured from the RECORDED instant: the cell
        # states both, so the floor's understatement is visible rather than
        # hidden inside a rounded lag.
        exact_gap = int((deploy - close).total_seconds())
    note = (
        f"window derived from the recorded deploy instant {instant} "
        f"(floored to the {AFTER_WINDOW_ALIGN} grid: {fmt_ts(floored)}; "
        f"+{offset:g} h, {length:g} h long)"
    )
    return fmt_ts(start), fmt_ts(end), note, fmt_ts(floored), deploy_gap, exact_gap


def ruled_cells(ruled: dict, eff_from: str, eff_to: str, reanchor, window_cell: str,
                 label: str):
    """The row's Window and boundaries cells, written from the AUTHORITY.

    The boundaries cell is written from the ruled block, never from the read:
    that is what keeps the guard from becoming circular (a cell rewritten
    from whatever arrived always matches).
    """
    boundaries = f"{eff_from} → {eff_to}"
    if not reanchor:
        return window_cell, boundaries
    ruled_win = ruled.get("ruled") or {}
    boundaries += (
        f" — **re-anchored**: the ruled window was "
        f"{ruled_win.get('from')} → {ruled_win.get('to')}; "
        f"**{_delay_text(reanchor.get('delay_hours'))}**; "
        f"**confound**: {reanchor.get('confound')}"
    )
    window_cell = f"{window_cell} — **re-anchored, no longer {label}**"
    return window_cell, boundaries


def main() -> None:
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("read_path")
    ap.add_argument("doc_path")
    ap.add_argument("out_path")
    ap.add_argument("writes_path")
    ap.add_argument("--row", choices=("before", "after"), default="before")
    ap.add_argument("--allow-lag-mismatch", action="store_true")
    ap.add_argument(
        "--projection-admissibility",
        help="JSON artifact from scripts/check_projection_admissibility.py (required for --row after)",
    )
    args = ap.parse_args()

    read = json.load(open(args.read_path))
    doc = open(args.doc_path, encoding="utf-8").read()

    window = read.get("window") or {}
    series = read.get("series")
    if not window or not isinstance(series, list) or not series:
        fail("the read carries no window/series — this is not a successful read")

    buckets = read.get("buckets")
    total = read.get("public_network_transfer_bytes")
    if buckets != len(series):
        fail(f"buckets ({buckets}) != series length ({len(series)})")
    if read.get("dropped_partial_tail") not in (0, None):
        fail(f"the read dropped a partial tail: {read.get('dropped_partial_tail')}")

    ssum = sum(b.get("public_network_transfer_bytes") or 0 for b in series)
    if ssum != total:
        fail(f"series sum ({ssum}) != reported window total ({total})")
    if series[0].get("timeframe_start") != window.get("from"):
        fail(
            f"first bucket starts {series[0].get('timeframe_start')}, "
            f"window starts {window.get('from')} — CLAMP, not a record"
        )
    if series[-1].get("timeframe_end") != window.get("to"):
        fail(
            f"last bucket ends {series[-1].get('timeframe_end')}, "
            f"window ends {window.get('to')}"
        )

    # --- the ruled window: ONE authoritative place ------------------------
    # The ruled window is read from the document's `ruled-window` block, never
    # from a table cell the fill rewrites, so the guard cannot be circular and
    # cannot be closed by rewriting the cell it was supposed to compare with.
    ruled = ruled_block(doc, args.row)
    if ruled is None:
        fail(
            f"the document carries no 'ruled-window: {args.row}' block -- the window "
            "must live in one authoritative place (not in a table cell the fill "
            "rewrites), and the fill compares the read against it: for the "
            "before-row it is the ruled window, for the after-row it is the window "
            "DERIVED from the recorded deploy instant"
        )
    eff_from = eff_to = None
    reanchor = None
    derive_note = None
    if args.row == "after":
        if ruled.get("reanchor"):
            fail(
                "the 'ruled-window: after' block declares a re-anchor -- the after "
                "window is DERIVED from the recorded deploy instant, and a "
                "re-anchor is not permitted on that row"
            )
        # The after window's derivation is BOUNDED by the before window's
        # close, so the instant cannot be mistyped into the before window
        # itself.  That bound is read from the before row's own authority.
        before_ruled = ruled_block(doc, "before")
        if before_ruled is None:
            fail(
                "the document carries no 'ruled-window: before' block -- the "
                "after window's derivation is bounded by the before window's "
                "close, and that bound must be read from the before row's own "
                "authority"
            )
        _before_from, before_close, _before_reanchor = effective_window(
            before_ruled, "before"
        )
        eff_from, eff_to, derive_note, floored_instant, deploy_gap, exact_gap = (
            derived_window(ruled, args.row, before_close=before_close)
        )
    else:
        eff_from, eff_to, reanchor = effective_window(ruled, args.row)
    if window.get("from") != eff_from or window.get("to") != eff_to:
        if args.row == "before":
            authority = (
                f"the ruled window for the {args.row}-row is {eff_from} -> {eff_to}"
            )
            hint = (
                "If this read is the NAMED FALLBACK, declare the re-anchor in the "
                "'ruled-window: before' block -- the fallback window, the delay and "
                "the confound -- and the fallback stays usable, with the re-anchor "
                "recorded in the same 3.3 row."
            )
        else:
            authority = (
                "the window DERIVED from the recorded deploy instant for the "
                f"{args.row}-row is {eff_from} -> {eff_to}"
            )
            hint = (
                "The after row's window is DERIVED from the recorded deploy "
                "instant and is never chosen at read time: a read that supplies "
                "its own window (A's own read, say) can never be accepted, so "
                "before = after can never be recorded."
            )
        fail(
            f"the read covers {window.get('from')} -> {window.get('to')}, but "
            f"{authority}. "
            "A wrong-window read is refused: the count file's window check "
            "cannot catch it, because the count is taken over the same window "
            "as the read and the two are wrong together. " + hint
        )

    projection_artifact = None
    projection_span = None
    projection_body_before = None
    if args.row == "after":
        if not args.projection_admissibility:
            fail(
                "--row after requires --projection-admissibility; a window with no "
                "queue-instrument evidence cannot be recorded"
            )
        if not os.path.exists(args.projection_admissibility):
            fail(
                "no projection-admissibility artifact at "
                f"{args.projection_admissibility}"
            )
        projection_artifact = json.load(open(args.projection_admissibility))
        validate_projection_admissibility(projection_artifact, eff_from, eff_to)
        projection_span = projection_admissibility_span(doc)
        projection_body_before = projection_span.group("body")
        if not is_pending(projection_body_before):
            fail("the projection-admissibility block is not the PENDING placeholder")
        projection_text = json.dumps(projection_artifact, indent=2, ensure_ascii=False)
        doc = (
            doc[: projection_span.start()]
            + "```json\n"
            + projection_text
            + "\n```"
            + doc[projection_span.end() :]
        )
    elif args.projection_admissibility:
        fail("--projection-admissibility is only valid with --row after")
    # --- the per-hour projection-omission instrument ----------------------
    # An hour in which the projection omitted a task is an hour whose Neon
    # egress is SMALLER than the change's real traffic, so the record's
    # hours-normalised ratio reads that hour as a BIGGER reduction: the
    # measurement would flatter the failure.  The after row is therefore
    # written only when every hour of its window is INSTRUMENTED and CLEAN --
    # at least one projection lane reported for the hour, and every lane that
    # reported carried no omission.
    instrument_rows: list[dict] = []
    instrument_lanes: list[str] = []
    instrument_rule_body: dict = {}
    if args.row == "after":
        instrument_rule_body = instrument_rule(doc)
        entries = read_omission_ledger(instrument_rule_body["ledger"])
        instrument_rows = instrument_hours(entries, eff_from, eff_to)
        ruled_hours = instrument_rule_body.get("hours")
        if ruled_hours is not None:
            try:
                ruled_hours = int(ruled_hours)
            except (TypeError, ValueError):
                fail(
                    "the 'instrument-rule: after' block's 'hours' is not a number: "
                    f"{ruled_hours!r}"
                )
            if ruled_hours != len(instrument_rows):
                fail(
                    f"the 'instrument-rule: after' block rules {ruled_hours} "
                    f"instrumented hour(s) and the derived window has "
                    f"{len(instrument_rows)} -- the instrument must cover the window "
                    "it certifies"
                )
        degraded = [row for row in instrument_rows if row["max_omission_count"] > 0]
        uncovered = [row for row in instrument_rows if not row["covered"]]
        if degraded:
            worst = max(degraded, key=lambda row: row["max_omission_count"])
            fail(
                f"the after window carries a projection omission in {len(degraded)} of "
                f"its {len(instrument_rows)} hours (worst: {worst['hour']}, "
                f"{worst['max_omission_count']} task(s) omitted) -- an hour in which "
                "the projection omitted a task is an hour whose Neon egress is SMALLER "
                "than the change's real traffic, so the hours-normalised ratio reads "
                "it as a BIGGER reduction. The after row is refused: that hour is "
                "inadmissible and must be excluded or re-measured (the record's named "
                "response)"
            )
        if uncovered:
            hours = ", ".join(row["hour"] for row in uncovered[:4])
            more = ", ..." if len(uncovered) > 4 else ""
            fail(
                f"the after window carries {len(uncovered)} of its "
                f"{len(instrument_rows)} hours with no instrument coverage "
                f"({hours}{more}) -- an hour no projection lane reported is UNMEASURED, "
                "and an unmeasured hour is not a clean hour: it cannot be shown to "
                "have been free of omissions. The after row is refused until the "
                "instrument covers the window"
            )

    # The block's own bucket count IS enforced here -- but AFTER the window
    # check, so a read that is both the wrong window AND a different length
    # is refused with the WINDOW message, which names the fallback path the
    # operator has to take.  The count is still enforced: a read that covers
    # the ruled window but reports the wrong number of buckets is refused.
    ruled_buckets = ruled.get("buckets")
    if ruled_buckets is not None:
        try:
            ruled_buckets = int(ruled_buckets)
        except (TypeError, ValueError):
            fail(
                f"the 'ruled-window: {args.row}' block's buckets is not a "
                f"number: {ruled_buckets!r}"
            )
        if ruled_buckets != buckets:
            fail(
                f"the ruled bucket count ({ruled_buckets}) != the read's bucket "
                f"count ({buckets})"
            )

    # --- the series blocks: one per series row, written one at a time -----
    before_row, before_cells, before_block = series_row(doc, "before")
    after_row, after_cells, after_block = series_row(doc, "after")
    if before_block == after_block:
        fail(f"both series rows name the same block ({before_block!r})")

    target_name = before_block if args.row == "before" else after_block
    other_name = after_block if args.row == "before" else before_block

    target = block_span(doc, target_name)
    other = block_span(doc, other_name)
    if not is_pending(target.group("body")):
        fail(
            f"the '{target_name}' block is not the PENDING placeholder — the "
            f"{args.row}-row's series has already been written into it"
        )
    if args.row == "before":
        if not is_pending(other.group("body")):
            fail(
                f"the '{other_name}' block is already filled — the after-window's "
                "series cannot precede the before-window's"
            )
    else:
        if is_pending(other.group("body")):
            fail(
                f"the '{other_name}' block is still PENDING — the before-row must "
                "be filled first; the after-row fill never writes the "
                "before-window's witness"
            )

    series_text = json.dumps(series, indent=2, ensure_ascii=False)
    doc = doc[: target.start()] + "```json\n" + series_text + "\n```" + doc[target.end() :]

    # --- the task-writes count -------------------------------------------
    if not os.path.exists(args.writes_path):
        fail(f"no task-write count file at {args.writes_path}")
    writes = json.load(open(args.writes_path))
    ww = writes.get("window") or {}
    if ww.get("from") != window.get("from") or ww.get("to") != window.get("to"):
        fail(
            f"the task-write count covers {ww.get('from')} -> {ww.get('to')}, "
            f"the read covers {window.get('from')} -> {window.get('to')}"
        )
    count = writes.get("tasks_touched_in_window")
    if not isinstance(count, int):
        fail("the task-write count file carries no tasks_touched_in_window")
    instant = writes.get("measured_at")
    if not instant:
        fail("the task-write count file carries no measured_at — the cell must state "
             "the snapshot's as-of instant")
    try:
        measured = parse_ts(instant)
    except Exception as exc:  # noqa: BLE001
        fail(f"the count file's measured_at ({instant!r}) is not a UTC timestamp: {exc}")
    # The window's close is a string from outside the tool too (the read file),
    # and the lag is measured from it -- so it is guarded for the same reason
    # as the before-window's close above: a malformed instant is a refusal with
    # a message, never a traceback.
    try:
        window_close = parse_ts(str(window["to"]))
    except (TypeError, ValueError):
        fail(
            f"the read's window end ({window.get('to')}) is not a UTC instant "
            "(YYYY-MM-DDTHH:MM:SSZ) -- the write-mix lag is measured from the "
            "window's close, so a close that cannot be read makes the lag "
            "unmeasurable"
        )
    lag = int((measured - window_close).total_seconds())
    if lag < 0:
        fail(
            f"the count's measured_at ({instant}) is BEFORE the window closed "
            f"({window['to']}) — that is not a count of this window"
        )

    if args.row == "after":
        # A window that has not closed cannot have a read.  The read tool
        # refuses an unclosed window; the fill refuses the DERIVATION of one,
        # rather than describe a window that cannot exist.
        read_at = read.get("read_at")
        if not read_at:
            fail(
                "the read carries no as-of instant ('read_at') — the derived "
                "window's closure is checked against the read's own instant, and "
                "without it a window that has not closed cannot be refused"
            )
        try:
            read_instant = parse_ts(str(read_at))
        except ValueError:
            fail(
                f"the read's as-of instant is not a UTC timestamp "
                f"(YYYY-MM-DDTHH:MM:SSZ): {read_at!r}"
            )
        if parse_ts(eff_to) > read_instant:
            fail(
                f"the derived after window ends {eff_to}, which is AFTER the "
                f"read's as-of instant ({read_at}) — a window that has not closed "
                "cannot have a read; the read tool refuses an unclosed window too"
            )

    note = ""
    if args.row == "after":
        _, before_data_cells = row_cells(doc, "| Before (production)")
        before_lag = lag_seconds_of(before_data_cells[4])
        if before_lag is None:
            fail(
                "the before-row's Task writes cell carries no lag marker — the "
                "after-window's count cannot be compared like-for-like against it"
            )
        if before_lag != lag and not args.allow_lag_mismatch:
            fail(
                f"the after-window's count lag ({fmt_lag(lag)}) differs from the "
                f"before-row's recorded lag ({fmt_lag(before_lag)}) — the two "
                "write-mix snapshots must be the same distance from their windows. "
                "Re-take the count at the matching lag, or pass "
                "--allow-lag-mismatch to record the difference next to the count."
            )
        if before_lag != lag:
            note = (
                f"this count's lag differs from the before-window's "
                f"({fmt_lag(before_lag)}), so the write-mix comparison is not "
                "like-for-like"
            )

    # --- the row being filled ---------------------------------------------
    # The prefix stops before the cell separator on purpose: a row that has
    # been re-anchored carries a longer Window cell and must still be found.
    prefix = "| Before (production)" if args.row == "before" else "| After (production)"
    row, cells = row_cells(doc, prefix)

    if args.row == "after":
        # The after row's boundaries are written from the DERIVATION (the
        # recorded deploy instant), never from the read: a row that takes its
        # own window from the read it is checking is the circularity the
        # before row's guard closed.
        cells[0], cells[1] = ruled_cells(ruled, eff_from, eff_to, reanchor,
                                         cells[0], "the ruled window")
        if derive_note:
            cells[0] = f"{cells[0]} — {derive_note}"
        cells[3] = str(buckets)
    else:
        if "pending" not in cells[2].lower():
            fail(f"the before-row's data_transfer_bytes cell is not pending: {cells[2]}")
        if cells[3].isdigit() and int(cells[3]) != buckets:
            fail(f"the before-row's observed-hours cell ({cells[3]}) != the read's "
                 f"bucket count ({buckets})")
        if ruled is not None:
            cells[0], cells[1] = ruled_cells(ruled, eff_from, eff_to, reanchor,
                                             cells[0], "window A")

    if "pending" not in cells[2].lower():
        fail(f"the {args.row}-row's data_transfer_bytes cell is not pending: {cells[2]}")
    cells[2] = fmt_bytes(total)

    if "pending" in cells[5].lower():
        projected = read.get("projected_monthly_bytes")
        if not isinstance(projected, int):
            fail("the read carries no projected_monthly_bytes")
        cells[5] = fmt_bytes(projected)

    if "pending" in cells[4].lower():
        cells[4] = build_writes_cell(count, instant, lag, note)
    elif args.row == "after":
        fail(f"the after-row's Task writes cell is already filled: {cells[4]}")

    if any("pending" in c.lower() for c in cells):
        fail(f"the {args.row}-row still has a pending cell: {cells}")
    doc = doc.replace(row, "| " + " | ".join(cells) + " |", 1)

    # --- the series row of the window being filled -------------------------
    if args.row == "before":
        srow, scells, _ = series_row(doc, "before")
        scells[1] = f"{eff_from} → {eff_to}"
    else:
        srow, scells, _ = series_row(doc, "after")
        scells[1] = f"{eff_from} → {eff_to}"
    if "pending" not in scells[2].lower():
        # The before row's bucket count is ruled in advance (24); the after
        # row's is not known until the after read. A ruled count must agree
        # with the read; an already-filled count is a stale artefact.
        if args.row == "after":
            fail(f"the after series row's Buckets cell is not pending: {scells[2]}")
        if not scells[2].isdigit():
            fail(f"the before series row's Buckets cell is neither pending nor a "
                 f"count: {scells[2]}")
        if int(scells[2]) != len(series):
            fail(f"the before series row's Buckets cell ({scells[2]}) != the read's "
                 f"bucket count ({len(series)})")
    scells[2] = str(len(series))
    doc = doc.replace(srow, "| " + " | ".join(scells) + " |", 1)

    if args.row == "after":
        # The deploy gap and the separation are DERIVED from the SAME floored
        # instant the window is derived from, and the fill writes BOTH.  A cell
        # the record names but the tool leaves pending is a cell the record
        # cannot claim — and the separation is what §3.2 reads the comparison
        # against.
        gap_row, gap_cells = confound_row(doc, "| Deploy gap")
        gap_cells[2] = (
            f"{fmt_lag(deploy_gap)} — from the before-window's close "
            f"({before_close}) to the recorded deploy instant, floored to the "
            f"hour ({floored_instant}); the recorded instant itself is "
            f"{ruled.get('deploy_instant')}, {fmt_lag(exact_gap)} from the close "
            f"— the floor understates the exact distance by "
            f"{fmt_lag(exact_gap - deploy_gap).lstrip('+')}"
        )
        doc = doc.replace(gap_row, "| " + " | ".join(gap_cells) + " |", 1)
        sep_row, sep_cells = confound_row(doc, "| Before→after separation")
        sep_cells[2] = (
            f"deploy gap + 48 h = {fmt_lag(deploy_gap + 48 * 3600)} — the distance "
            "between the two windows' midpoints"
        )
        doc = doc.replace(sep_row, "| " + " | ".join(sep_cells) + " |", 1)
        # The instrument is WRITTEN beside the after row: the block carries
        # every hour's value, and the row carries the summary a reader sees.
        instrument_lanes = sorted(
            {lane for row in instrument_rows for lane in row["lanes_reporting"]}
        )
        result = anchored_block(
            doc, INSTRUMENT_RESULT_ANCHOR_RE, "after", "instrument-result: after"
        )
        if not is_pending(result.group("body")):
            fail(
                "the 'instrument-result: after' block is not the PENDING placeholder "
                "-- the per-hour instrument has already been written into it"
            )
        body = json.dumps(
            {
                "window": {"from": eff_from, "to": eff_to},
                "ledger": instrument_rule_body.get("ledger"),
                "rule": instrument_rule_body.get("rule"),
                "hours": instrument_rows,
                "max_omission_count": max(
                    (row["max_omission_count"] for row in instrument_rows), default=0
                ),
                "lanes_reporting": instrument_lanes,
                "admissible": True,
            },
            indent=2,
            ensure_ascii=False,
        )
        doc = doc[: result.start()] + "```json\n" + body + "\n```" + doc[result.end():]
        inst_row, inst_cells = confound_row(
            doc, "| Projection-omission instrument (per hour)"
        )
        inst_cells[2] = (
            f"{len(instrument_rows)} h instrumented and clean -- every hour's maximum "
            f"omission count is 0, across {len(instrument_lanes)} projection lane(s) "
            f"({', '.join(instrument_lanes)}); the per-hour values are in the "
            "'after-window-omission-instrument' block below"
        )
        doc = doc.replace(inst_row, "| " + " | ".join(inst_cells) + " |", 1)

    # --- verify what was actually written ----------------------------------
    # The series is the record's retained witness; the tool must not report a
    # write it did not make. Re-read the written document and prove the
    # target block carries the series and that the other block is untouched.
    written = doc
    written_target = block_span(written, target_name)
    written_body = written_target.group("body")
    if is_pending(written_body):
        fail(f"the '{target_name}' block is still PENDING in the written document")
    try:
        parsed = json.loads(written_body)
    except Exception as exc:  # noqa: BLE001
        fail(f"the '{target_name}' block is not valid JSON after the write: {exc}")
    if not isinstance(parsed, list) or len(parsed) != len(series):
        fail(
            f"the '{target_name}' block carries {len(parsed) if isinstance(parsed, list) else 'a non-array'} "
            f"objects, expected the read's {len(series)}"
        )
    if parsed[0].get("timeframe_start") != series[0].get("timeframe_start"):
        fail("the written series' first bucket does not match the read's")
    written_other = block_span(written, other_name)
    other_body_now = written_other.group("body")
    other_body_before = other.group("body")
    if other_body_now != other_body_before:
        fail(f"the '{other_name}' block was modified — only the filled row's block may change")

    if args.row == "after":
        written_projection = projection_admissibility_span(written)
        try:
            written_projection_artifact = json.loads(written_projection.group("body"))
        except Exception as exc:  # noqa: BLE001
            fail(f"the written projection-admissibility block is invalid JSON: {exc}")
        if written_projection_artifact != projection_artifact:
            fail("the written projection-admissibility block does not match its source artifact")
        written_inst = anchored_block(
            written, INSTRUMENT_RESULT_ANCHOR_RE, "after", "instrument-result: after"
        )
        written_inst_body = written_inst.group("body")
        if is_pending(written_inst_body):
            fail(
                "the 'instrument-result: after' block is still PENDING in the written "
                "document"
            )
        try:
            parsed_inst = json.loads(written_inst_body)
        except Exception as exc:  # noqa: BLE001
            fail(
                "the 'instrument-result: after' block is not valid JSON after the "
                f"write: {exc}"
            )
        if len(parsed_inst.get("hours") or []) != len(instrument_rows):
            fail(
                "the written instrument block carries "
                f"{len(parsed_inst.get('hours') or [])} hour(s), expected the window's "
                f"{len(instrument_rows)}"
            )

    open(args.out_path, "w", encoding="utf-8").write(written)

    print(
        json.dumps(
            {
                "out": args.out_path,
                "row": args.row,
                "buckets": len(series),
                "window_total_bytes": total,
                "window_total": fmt_bytes(total),
                "projected_monthly_bytes": read.get("projected_monthly_bytes"),
                "first_start": series[0].get("timeframe_start"),
                "last_end": series[-1].get("timeframe_end"),
                "counter": read.get("counter"),
                "tasks_touched_in_window": count,
                "measured_at": instant,
                "lag_after_close": fmt_lag(lag),
                "lag_note": note or None,
                "ruled_window": {"from": eff_from, "to": eff_to} if ruled else None,
                "window_source": (
                    "the ruled window (the 'ruled-window: before' block)"
                    if args.row == "before"
                    else "DERIVED from the recorded deploy instant "
                         "('ruled-window: after' block)"
                ),
                "deploy_instant": ruled.get("deploy_instant") if args.row == "after" else None,
                "reanchor_declared": bool(reanchor),
                "series_block_written": target_name,
                "series_objects_written": len(parsed),
                "series_block_untouched": other_name,
                "series_block_verified": True,
                "projection_admissibility": (
                    {
                        "path": args.projection_admissibility,
                        "admissible": projection_artifact.get("admissible"),
                        "completed_run_count": projection_artifact.get("completedRunCount"),
                        "omission_count_total": projection_artifact.get("omissionCountTotal"),
                    }
                    if projection_artifact is not None
                    else None
                ),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
