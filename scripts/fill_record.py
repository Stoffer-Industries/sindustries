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
# The name is ANY name, not just 'before'/'after': a record that carries
# more than one A/B (this record carries §3's pair and §5's pair) gives
# each window its own name, and the fill resolves the block BY that name.
RULED_ANCHOR_RE = re.compile(
    r"(?m)^<!--\s*ruled-window:\s*(?P<name>[a-z0-9-]+)\s*-->\s*$"
)
PROJECTION_ADMISSIBILITY_ANCHOR_RE = re.compile(
    r"(?m)^<!--\s*projection-admissibility:\s*(?P<name>[a-z0-9-]+)\s*-->\s*$"
)

# The LEVEL-2 heading that opens a section.  A window's SCOPE is the level-2
# section its ruled-window block lives in: the window's RULING (§5.1) and
# the window's RECORD table (§5.2) are sibling SUBSECTIONS of one level-2
# section, so the scope must not cut at every heading -- but it must cut at
# the level-2 boundary, because that is where the two tables that share a
# row prefix (§3.3's and §5.2's both carry '| Before (production') are
# separated.
SECTION_HEADING_RE = re.compile(r"(?m)^##\s+(?P<title>.+?)\s*$")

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


def section_title_at(doc: str, offset: int) -> str:
    """The title of the level-2 section that contains a character offset."""
    title = ""
    for m in SECTION_HEADING_RE.finditer(doc):
        if m.start() > offset:
            break
        title = m.group("title").strip()
    return title


def section_bounds(doc: str, title: str):
    """The span of the level-2 section with this exact title.

    The span is computed in the document being searched, never cached as
    offsets: the fill rewrites the document as it goes, and a cached span
    would drift the moment the first write changed the text before it.
    """
    starts = [
        m for m in SECTION_HEADING_RE.finditer(doc)
        if m.group("title").strip() == title
    ]
    if len(starts) != 1:
        fail(f"expected exactly 1 '## {title}' section, found {len(starts)}")
    start = starts[0].start()
    end = len(doc)
    nxt = SECTION_HEADING_RE.search(doc, starts[0].end())
    if nxt is not None:
        end = nxt.start()
    return start, end


def _rows_with_prefix(doc: str, prefix: str, scope=None):
    """Every row that starts with `prefix`, as (offset, row text).

    When a scope is given (the title of a level-2 section), only the rows
    INSIDE that section are considered: a prefix that matches two tables in
    two sections is not ambiguous when the window's own section is known,
    and it is refused when it is not.
    """
    bounds = None
    if scope:
        bounds = section_bounds(doc, scope)
    rows = []
    offset = 0
    for line in doc.splitlines(keepends=True):
        text = line[:-1] if line.endswith("\n") else line
        if text.startswith(prefix):
            if bounds is None or (bounds[0] <= offset < bounds[1]):
                rows.append((offset, text))
        offset += len(line)
    return rows


def _scope_where(scope) -> str:
    if not scope:
        return " in the whole document"
    return f" in section {scope!r}"


def _replace_row(doc: str, offset: int, old: str, new: str) -> str:
    """Replace the row at `offset`, positionally.

    The lookup that found the row is scoped to the window's own section; a
    document-wide first-occurrence replace is not.  Two windows' rows can
    carry the SAME text -- another pair's identical pending row -- and a
    global replace would then rewrite the FIRST one in the document, in the
    wrong section, silently, because the text matches.  The offset the
    scoped lookup already carries is what makes the write land in the
    section the lookup chose.
    """
    if doc[offset:offset + len(old)] != old:
        fail("the row to write is no longer at the offset it was read from")
    return doc[:offset] + new + doc[offset + len(old):]


def row_cells(doc: str, prefix: str, scope=None):
    rows = _rows_with_prefix(doc, prefix, scope)
    if len(rows) != 1:
        fail(
            f"expected exactly 1 '{prefix}' row{_scope_where(scope)}, "
            f"found {len(rows)}"
        )
    offset, text = rows[0]
    cells = [c.strip() for c in text.strip().strip("|").split(" | ")]
    if len(cells) != 6:
        fail(f"the {prefix!r} row has {len(cells)} cells, expected 6")
    return offset, text, cells


def confound_row(doc: str, prefix: str, scope=None):
    """A 3-cell §3.3 row (the deploy gap, the separation): its text and cells."""
    rows = _rows_with_prefix(doc, prefix, scope)
    if len(rows) != 1:
        fail(
            f"expected exactly 1 '{prefix}' row{_scope_where(scope)}, "
            f"found {len(rows)}"
        )
    offset, text = rows[0]
    cells = [c.strip() for c in text.strip().strip("|").split(" | ")]
    if len(cells) != 3:
        fail(f"the {prefix!r} row has {len(cells)} cells, expected 3")
    return offset, text, cells


def series_row(doc: str, window: str, scope=None):
    """The series row for one window: its text, its cells and its block name."""
    prefix = SERIES_ROW_PREFIX[window]
    rows = _rows_with_prefix(doc, prefix, scope)
    if len(rows) != 1:
        fail(
            f"expected exactly 1 '{prefix}' series row{_scope_where(scope)}, "
            f"found {len(rows)}"
        )
    offset, text = rows[0]
    cells = [c.strip() for c in text.strip().strip("|").split(" | ")]
    if len(cells) != 4:
        fail(f"the {prefix!r} series row has {len(cells)} cells, expected 4")
    m = BLOCK_NAME_RE.search(cells[3])
    if not m:
        fail(
            f"the {prefix!r} series row's Contents cell names no block "
            f"(expected a backticked `<name>-series`): {cells[3]}"
        )
    return offset, text, cells, m.group("name")


def block_span(doc: str, name: str, scope=None):
    """The span of the fenced JSON block anchored to `name`."""
    anchors = [a for a in ANCHOR_RE.finditer(doc) if a.group("name") == name]
    if len(anchors) != 1:
        fail(f"expected exactly 1 '<!-- series-block: {name} -->' anchor, found {len(anchors)}")
    anchor = anchors[0]
    if scope:
        bounds = section_bounds(doc, scope)
        if not (bounds[0] <= anchor.start() < bounds[1]):
            fail(
                f"the 'series-block: {name}' anchor is in section "
                f"{section_title_at(doc, anchor.start())!r}, not in the window's "
                f"own section {scope!r} -- a window's series is written into "
                "that window's own block, and a block that lives in another "
                "section is another window's witness"
            )
    fences = [f for f in FENCE_RE.finditer(doc) if f.start() > anchor.end()]
    if not fences:
        fail(f"no fenced JSON block follows the 'series-block: {name}' anchor")
    return fences[0]


def is_pending(body: str) -> bool:
    return '"status": "PENDING"' in body


def ruled_anchor(doc: str, name: str):
    """The authoritative ruled window for one name, and the SECTION it lives in.

    The ruled window lives in ONE place -- a fenced JSON block anchored
    `<!-- ruled-window: <name> -->` -- and never in a table cell the fill
    rewrites.  Returns None when the document rules no window for that row.

    The section is the window's SCOPE: every row, series block and
    admissibility artefact the fill binds for this window must live in it.
    Without a scope, a prefix that matches two tables (§3.3's and §5.2's
    both carry '| Before (production') is ambiguous, and a series row that
    names another window's block sends the write to the wrong place.
    """
    anchors = [a for a in RULED_ANCHOR_RE.finditer(doc) if a.group("name") == name]
    if len(anchors) > 1:
        fail(
            f"expected at most 1 '<!-- ruled-window: {name} -->' anchor, "
            f"found {len(anchors)}"
        )
    if not anchors:
        return None, None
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
    return body, section_title_at(doc, anchors[0].start())


def ruled_block(doc: str, name: str):
    """The authoritative ruled window for one row, read from the document."""
    body, _scope = ruled_anchor(doc, name)
    return body


def projection_admissibility_span(doc: str, name: str = "after", scope=None):
    """The fenced JSON evidence block for one window's queue instrument.

    The anchor is per WINDOW, not per record: the artefact proves that
    THIS window's hours are covered, so the evidence block that carries it
    lives in the same section as that window's own block.
    """
    anchors = [
        a for a in PROJECTION_ADMISSIBILITY_ANCHOR_RE.finditer(doc)
        if a.group("name") == name
    ]
    if len(anchors) != 1:
        fail(
            f"expected exactly 1 '<!-- projection-admissibility: {name} -->' "
            f"anchor, found {len(anchors)}"
        )
    if scope:
        bounds = section_bounds(doc, scope)
        if not (bounds[0] <= anchors[0].start() < bounds[1]):
            fail(
                f"the 'projection-admissibility: {name}' anchor is in section "
                f"{section_title_at(doc, anchors[0].start())!r}, not in the "
                f"window's own section {scope!r} -- the queue-instrument "
                "evidence must be the evidence for THIS window"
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
        if not isinstance(hour.get("nonVacuousRuns"), int) or hour["nonVacuousRuns"] < 1:
            fail(
                f"projection-admissibility hour {index} has no completed projection "
                "pass with a non-zero hydrated task count"
            )
        if (
            not isinstance(hour.get("maxHydratedTaskCount"), int)
            or hour["maxHydratedTaskCount"] < 1
        ):
            fail(
                f"projection-admissibility hour {index} has no positive hydrated task count"
            )
    return hours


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


def ruled_gap_and_separation(ruled: dict, before_from: str, before_close: str,
                             eff_from: str, eff_to: str):
    """The deploy gap and the before->after separation for a RULED after-window.

    On the DERIVED path the separation is `deploy gap + 48 h`, because the
    derived window IS the window that gap selects.  On the RULED path the
    window is not that window -- it is ruled in its own block and can stand
    any distance from the derived one -- so `deploy gap + 48 h` is the DERIVED
    window's separation and NOT this one's.  The separation is defined as the
    distance between the two windows' MIDPOINTS, so it is measured from the
    two ruled windows themselves.

    Returns (gap_cell_text, separation_cell_text).
    """
    # ONE key on the ruled path: 'deploy_instant_recorded'.  The block's own
    # note says the key is named so that the legacy 'deploy_instant' is
    # ABSENT -- that absence is what makes the block a RULED one -- so reading
    # the legacy key here would re-admit the ambiguity the rename removed.
    # The refusal message names the key this path reads, and nothing else.
    instant = ruled.get("deploy_instant_recorded")
    if not instant:
        fail(
            "the ruled-window block records no deploy instant "
            "('deploy_instant_recorded'), so the deploy gap cannot be measured "
            "from the record's own authority"
        )
    deploy = parse_ts(str(instant))
    close = parse_ts(str(before_close))
    floored = deploy.replace(minute=0, second=0, microsecond=0)
    deploy_gap = int((floored - close).total_seconds())
    exact_gap = int((deploy - close).total_seconds())
    if deploy_gap < 0:
        fail(
            f"the deploy gap is negative ({fmt_lag(deploy_gap)}) -- the "
            f"before-window's close ({before_close}) is after the floored "
            f"deploy instant ({fmt_ts(floored)})"
        )

    def midpoint(a: str, b: str) -> datetime:
        start, end = parse_ts(str(a)), parse_ts(str(b))
        return start + (end - start) / 2

    separation = int(
        round((midpoint(eff_from, eff_to) - midpoint(before_from, before_close)).total_seconds())
    )
    if separation <= 0:
        fail(
            f"the before->after separation is not positive ({fmt_lag(separation)}) "
            f"-- the before window ({before_from} -> {before_close}) must close "
            f"before the after window ({eff_from} -> {eff_to}) opens"
        )

    gap_text = (
        f"{fmt_lag(deploy_gap)} — from the before-window's close "
        f"({before_close}) to the recorded deploy instant, floored to the "
        f"hour ({fmt_ts(floored)}); the recorded instant itself is "
        f"{instant}, {fmt_lag(exact_gap)} from the close "
        f"— the floor understates the exact distance by "
        f"{fmt_lag(exact_gap - deploy_gap).lstrip('+')}"
    )
    derived_separation = deploy_gap + 48 * 3600
    separation_text = (
        f"{fmt_lag(separation)} — the distance between the two ruled windows' "
        f"midpoints (the before window {before_from} → {before_close}, the "
        f"after window {eff_from} → {eff_to}); on the RULED path this is NOT "
        f"`deploy gap + 48 h` ({fmt_lag(derived_separation)}), which is the "
        f"DERIVED window's separation"
    )
    return gap_text, separation_text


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


def wrong_window_authority(row: str, window_name: str, eff_from: str, eff_to: str,
                          derived: bool) -> str:
    """The authority the wrong-window refusal quotes, with the window's own
    provenance.  A DERIVED window comes from the recorded deploy instant; a
    RULED window comes from its own block and was chosen in advance.  The
    derived wording is unchanged, byte for byte.
    """
    if row == "before":
        return f"the ruled window for the {row}-row is {eff_from} -> {eff_to}"
    if derived:
        return (
            "the window DERIVED from the recorded deploy instant for the "
            f"{row}-row is {eff_from} -> {eff_to}"
        )
    return (
        f"the window RULED in the 'ruled-window: {window_name}' block for the "
        f"{row}-row is {eff_from} -> {eff_to}"
    )


def wrong_window_hint(row: str, derived: bool) -> str:
    """The hint the wrong-window refusal gives the operator.  A derived
    window's remedy is the deploy instant; a ruled window's remedy is the
    block, because the window was chosen in advance and never at read time.
    The derived wording is unchanged, byte for byte.
    """
    if row == "before":
        return (
            "If this read is the NAMED FALLBACK, declare the re-anchor in the "
            "'ruled-window: before' block -- the fallback window, the delay and "
            "the confound -- and the fallback stays usable, with the re-anchor "
            "recorded in the same 3.3 row."
        )
    if derived:
        return (
            "The after row's window is DERIVED from the recorded deploy "
            "instant and is never chosen at read time: a read that supplies "
            "its own window (A's own read, say) can never be accepted, so "
            "before = after can never be recorded."
        )
    return (
        "The after row's window is RULED in its own 'ruled-window' block and "
        "was chosen in advance, before any number for it existed: a read that "
        "supplies its own window (A's own read, say) can never be accepted, "
        "so before = after can never be recorded."
    )


def unclosed_window_message(eff_to: str, read_at: str, derived: bool) -> str:
    """The unclosed-window refusal, with the window's own provenance.  A
    derived window's message is unchanged, byte for byte.
    """
    provenance = "derived" if derived else "ruled"
    return (
        f"the {provenance} after window ends {eff_to}, which is AFTER the "
        f"read's as-of instant ({read_at}) — a window that has not closed "
        "cannot have a read; the read tool refuses an unclosed window too"
    )


def main() -> None:
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("read_path")
    ap.add_argument("doc_path")
    ap.add_argument("out_path")
    ap.add_argument("writes_path")
    ap.add_argument("--row", choices=("before", "after"), default="before")
    ap.add_argument(
        "--ruled-window",
        help=(
            "the name of the 'ruled-window: <name>' block that governs this "
            "fill (default: the row's own name). The block's section is the "
            "window's SCOPE: every row, series block and admissibility "
            "artefact bound to this window must live in it."
        ),
    )
    ap.add_argument(
        "--before-window",
        help=(
            "the name of the 'ruled-window: <name>' block that carries the "
            "BEFORE window this row is compared against (default: 'before'). "
            "It is named explicitly, never guessed from the row's own name."
        ),
    )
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
    # The window's IDENTITY is its ruled-window block's NAME.  The block is
    # resolved by that name, and the section it lives in is the window's
    # SCOPE: a row prefix that matches two tables (§3.3's and §5.2's both
    # carry '| Before (production') is resolved inside the window's own
    # section, and a series block that lives in another section is refused
    # rather than written into.
    window_name = args.ruled_window or args.row
    before_name = args.before_window or "before"
    ruled, scope = ruled_anchor(doc, window_name)
    if ruled is None:
        fail(
            f"the document carries no 'ruled-window: {window_name}' block -- the window "
            "must live in one authoritative place (not in a table cell the fill "
            "rewrites), and the fill compares the read against it: for the "
            "before-row it is the ruled window, for the after-row it is the window "
            "DERIVED from the recorded deploy instant"
        )
    eff_from = eff_to = None
    reanchor = None
    derive_note = None
    derived = True
    if args.row == "after":
        if ruled.get("reanchor"):
            fail(
                "the 'ruled-window: after' block declares a re-anchor -- the after "
                "window is DERIVED from the recorded deploy instant, and a "
                "re-anchor is not permitted on that row"
            )
        # The after window's derivation is BOUNDED by the before window's
        # close, so the instant cannot be mistyped into the before window
        # itself.  That bound is read from the before row's own authority --
        # named explicitly, because a record can carry more than one pair.
        before_ruled = ruled_block(doc, before_name)
        if before_ruled is None:
            fail(
                f"the document carries no 'ruled-window: {before_name}' block -- the "
                "after window's derivation is bounded by the before window's "
                "close, and that bound must be read from the before row's own "
                "authority"
            )
        before_from, before_close, _before_reanchor = effective_window(
            before_ruled, before_name
        )
        if window_name != args.row and (ruled.get("ruled") or {}).get("from"):
            # A NAMED window may be RULED in its own block -- the read tool
            # already accepts exactly this ('ruled-window: <name>' with its
            # own 'ruled' window), so the fill must accept it too or the two
            # would disagree about one window.  The built-in 'after' row
            # keeps its DERIVED rule: its derivation is the method's rule, and
            # changing it is a ruling, not a tool change.
            eff_from, eff_to, reanchor = effective_window(ruled, window_name)
            derive_note = None
            derived = False
        else:
            eff_from, eff_to, derive_note, floored_instant, deploy_gap, exact_gap = (
                derived_window(ruled, window_name, before_close=before_close)
            )
    else:
        eff_from, eff_to, reanchor = effective_window(ruled, window_name)
    if window.get("from") != eff_from or window.get("to") != eff_to:
        authority = wrong_window_authority(
            args.row, window_name, eff_from, eff_to, derived
        )
        hint = wrong_window_hint(args.row, derived)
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
        projection_span = projection_admissibility_span(doc, window_name, scope)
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
            f"the 'ruled-window: {window_name}' block's buckets is not a "
                f"number: {ruled_buckets!r}"
            )
        if ruled_buckets != buckets:
            fail(
                f"the ruled bucket count ({ruled_buckets}) != the read's bucket "
                f"count ({buckets})"
            )

    # --- the series blocks: one per series row, written one at a time -----
    _, _, _, before_block = series_row(doc, "before", scope)
    _, _, _, after_block = series_row(doc, "after", scope)
    if before_block == after_block:
        fail(f"both series rows name the same block ({before_block!r})")

    target_name = before_block if args.row == "before" else after_block
    other_name = after_block if args.row == "before" else before_block

    target = block_span(doc, target_name, scope)
    other = block_span(doc, other_name, scope)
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
            fail(unclosed_window_message(eff_to, read_at, derived))

    note = ""
    if args.row == "after":
        _, _, before_data_cells = row_cells(doc, "| Before (production", scope)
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
    prefix = "| Before (production" if args.row == "before" else "| After (production"
    row_offset, row, cells = row_cells(doc, prefix, scope)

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
    doc = _replace_row(doc, row_offset, row, "| " + " | ".join(cells) + " |")

    # --- the series row of the window being filled -------------------------
    if args.row == "before":
        srow_offset, srow, scells, _ = series_row(doc, "before", scope)
        scells[1] = f"{eff_from} → {eff_to}"
    else:
        srow_offset, srow, scells, _ = series_row(doc, "after", scope)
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
    doc = _replace_row(doc, srow_offset, srow, "| " + " | ".join(scells) + " |")

    if args.row == "after" and derived:
        # The deploy gap and the separation are DERIVED from the SAME floored
        # instant the window is derived from, and the fill writes BOTH.  A cell
        # the record names but the tool leaves pending is a cell the record
        # cannot claim — and the separation is what §3.2 reads the comparison
        # against.
        gap_offset, gap_row, gap_cells = confound_row(doc, "| Deploy gap", scope)
        gap_cells[2] = (
            f"{fmt_lag(deploy_gap)} — from the before-window's close "
            f"({before_close}) to the recorded deploy instant, floored to the "
            f"hour ({floored_instant}); the recorded instant itself is "
            f"{ruled.get('deploy_instant')}, {fmt_lag(exact_gap)} from the close "
            f"— the floor understates the exact distance by "
            f"{fmt_lag(exact_gap - deploy_gap).lstrip('+')}"
        )
        doc = _replace_row(doc, gap_offset, gap_row, "| " + " | ".join(gap_cells) + " |")
        sep_offset, sep_row, sep_cells = confound_row(
            doc, "| Before→after separation", scope
        )
        sep_cells[2] = (
            f"deploy gap + 48 h = {fmt_lag(deploy_gap + 48 * 3600)} — the distance "
            "between the two windows' midpoints"
        )
        doc = _replace_row(doc, sep_offset, sep_row, "| " + " | ".join(sep_cells) + " |")
    elif args.row == "after":
        # The RULED path -- reached only when `derived` is False, which (see
        # the window resolution above) means `window_name != args.row`: the
        # window is RULED in its own block, so the block carries no 'derive'
        # object and no 'deploy_instant'.  The deploy gap and the separation
        # are still MEASURED
        # facts and they are measured from the record's own authority -- the
        # recorded deploy instant in this block and the two ruled windows'
        # boundaries -- NOT from the derived path's `deploy gap + 48 h`, which
        # is the DERIVED window's separation.  On this path the ruled window
        # stands away from the derived one, so that formula is the wrong
        # number; a hand-written cell here has no authority to check it
        # against, which is why the tool writes it.
        gap_text, separation_text = ruled_gap_and_separation(
            ruled, before_from, before_close, eff_from, eff_to
        )
        gap_offset, gap_row, gap_cells = confound_row(doc, "| Deploy gap", scope)
        gap_cells[2] = gap_text
        doc = _replace_row(doc, gap_offset, gap_row, "| " + " | ".join(gap_cells) + " |")
        sep_offset, sep_row, sep_cells = confound_row(
            doc, "| Before→after separation", scope
        )
        sep_cells[2] = separation_text
        doc = _replace_row(doc, sep_offset, sep_row, "| " + " | ".join(sep_cells) + " |")
        # The tool must not report a write it did not make: re-read both cells
        # out of the written document and prove they carry the computed values.
        for prefix, expected in (
            ("| Deploy gap", gap_text),
            ("| Before→after separation", separation_text),
        ):
            _off, _row, written_cells = confound_row(doc, prefix, scope)
            if written_cells[2] != expected:
                fail(
                    f"the '{prefix.strip()}' cell does not carry the value the fill "
                    "computed -- the write did not land"
                )

    # --- verify what was actually written ----------------------------------
    # The series is the record's retained witness; the tool must not report a
    # write it did not make. Re-read the written document and prove the
    # target block carries the series and that the other block is untouched.
    written = doc
    written_target = block_span(written, target_name, scope)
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
    written_other = block_span(written, other_name, scope)
    other_body_now = written_other.group("body")
    other_body_before = other.group("body")
    if other_body_now != other_body_before:
        fail(f"the '{other_name}' block was modified — only the filled row's block may change")

    if args.row == "after":
        written_projection = projection_admissibility_span(written, window_name, scope)
        try:
            written_projection_artifact = json.loads(written_projection.group("body"))
        except Exception as exc:  # noqa: BLE001
            fail(f"the written projection-admissibility block is invalid JSON: {exc}")
        if written_projection_artifact != projection_artifact:
            fail("the written projection-admissibility block does not match its source artifact")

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
                    else (
                        "DERIVED from the recorded deploy instant "
                        "('ruled-window: after' block)"
                        if derived
                        else "the ruled window (the 'ruled-window: after' block)"
                    )
                ),
                # The recorded instant is read under EITHER key: a derived
                # block carries 'deploy_instant', a ruled block carries the
                # renamed 'deploy_instant_recorded'.  Reporting null for an
                # instant the block records is a misdescription, not a fact.
                "deploy_instant": (
                    (ruled.get("deploy_instant") or ruled.get("deploy_instant_recorded"))
                    if args.row == "after"
                    else None
                ),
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
