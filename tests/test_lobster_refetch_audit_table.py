"""AC1 guard for task `ea61dc67` — the Lobster Rust engine's `api_get_task` audit table.

The audit table in `docs/systems/tasks.md` (section *The Rust engine's per-task
detail reads (task `ea61dc67` AC1)*) classifies every live `api_get_task` call
site in `agents/workflows/feature-task/src`. AC1's verification also asks for
"a test or lint [that] greps the call sites and fails if the table and the code
disagree" — this is that guard.

It fails when:
  * a call site exists in the Rust sources with no row in the table;
  * a row points at a call site that no longer exists (or has drifted to a
    different line);
  * a row's recorded enclosing function no longer matches the code;
  * a row's class is not one of (a) / (b) / (c);
  * the doc's totals line does not match the rows.

Run it locally with:

    python -m unittest discover -s tests -p 'test_lobster_refetch_audit_table.py'

CI runs it unconditionally in the `python workflow tests` job.
"""

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
RUST_SRC_DIR = REPO_ROOT / "agents" / "workflows" / "feature-task" / "src"
DOCS_PATH = REPO_ROOT / "docs" / "systems" / "tasks.md"

SECTION_HEADING = "### The Rust engine's per-task detail reads (task `ea61dc67` AC1)"
TABLE_HEADING = "#### The audit table"

# `api_get_task(` — the call itself. The `(` keeps `use` re-exports
# (`api_get_task,`) and doc comments out of the population.
CALL_RE = re.compile(r"\bapi_get_task\s*\(")
# The function definition is not a call site.
DEFINITION_RE = re.compile(r"\bfn\s+api_get_task\b")
# A Rust function declaration, used to recover the enclosing function.
FUNC_DECL_RE = re.compile(
    r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+"
    r"([A-Za-z_][A-Za-z0-9_]*)"
)
TOTALS_RE = re.compile(
    r"\*\*Totals:\s*\(a\)\s*(\d+)\D+\(b\)\s*(\d+)\D+\(c\)\s*(\d+)\.\*\*"
)


def rust_call_sites():
    """Every live `api_get_task(` call site: {("file.rs", line): enclosing_fn}."""
    sites = {}
    for path in sorted(RUST_SRC_DIR.glob("*.rs")):
        lines = path.read_text(encoding="utf-8").splitlines()
        for lineno, line in enumerate(lines, start=1):
            stripped = line.strip()
            # Doc comments and line comments name the helper; they are not calls.
            if stripped.startswith("//"):
                continue
            if not CALL_RE.search(line):
                continue
            if DEFINITION_RE.search(line):
                continue
            enclosing_fn = None
            for back in range(lineno - 2, -1, -1):
                match = FUNC_DECL_RE.match(lines[back])
                if match:
                    enclosing_fn = match.group(1)
                    break
            sites[(path.name, lineno)] = enclosing_fn
    return sites


def audit_rows():
    """The audit table's rows: [(row_no, file, line, enclosing_fn, class)]."""
    text = DOCS_PATH.read_text(encoding="utf-8")
    start = text.index(SECTION_HEADING)
    section = text[start:]
    table_start = section.index(TABLE_HEADING)
    rows = []
    for line in section[table_start:].splitlines()[1:]:
        stripped = line.strip()
        if not stripped:
            continue
        if not stripped.startswith("|"):
            break
        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) < 6 or not cells[0].isdigit():
            continue
        site = cells[1].replace("`", "").strip()
        if ":" not in site:
            continue
        filename, _, lineno = site.rpartition(":")
        rows.append(
            (
                int(cells[0]),
                filename,
                int(lineno),
                cells[2].replace("`", "").strip(),
                cells[5].replace("*", "").replace("`", "").strip(),
            )
        )
    return rows


def totals_line():
    """The doc's claimed `(a) / (b) / (c)` counts, or None when absent."""
    match = TOTALS_RE.search(DOCS_PATH.read_text(encoding="utf-8"))
    if not match:
        return None
    return tuple(int(value) for value in match.groups())


def disagreements(rows, sites):
    """The ways the table and the code can disagree (empty means they agree)."""
    problems = []
    table_sites = {(filename, lineno): fn for _, filename, lineno, fn, _ in rows}
    for site in sorted(set(sites) - set(table_sites)):
        problems.append(f"call site with no table row: {site[0]}:{site[1]}")
    for site in sorted(set(table_sites) - set(sites)):
        problems.append(f"table row with no call site: {site[0]}:{site[1]}")
    for site in sorted(set(table_sites) & set(sites)):
        recorded = table_sites[site]
        actual = sites[site]
        if recorded != actual:
            problems.append(
                f"enclosing fn drift at {site[0]}:{site[1]}: table says {recorded!r}, "
                f"code says {actual!r}"
            )
    for _, _, _, _, klass in rows:
        if klass not in {"(a)", "(b)", "(c)"}:
            problems.append(f"unknown class {klass!r}")
    return problems


class LobsterRefetchAuditTableTest(unittest.TestCase):
    def test_table_and_code_agree_today(self):
        rows = audit_rows()
        sites = rust_call_sites()
        self.assertTrue(rows, "the audit table was not found in docs/systems/tasks.md")
        self.assertEqual(disagreements(rows, sites), [])

    def test_table_rows_are_well_formed(self):
        rows = audit_rows()
        self.assertEqual([row[0] for row in rows], list(range(1, len(rows) + 1)))
        for _, filename, lineno, enclosing_fn, klass in rows:
            self.assertRegex(filename, r"\.rs$")
            self.assertGreater(lineno, 0)
            self.assertTrue(enclosing_fn, f"row has no enclosing fn: {filename}:{lineno}")
            self.assertIn(klass, {"(a)", "(b)", "(c)"})

    def test_totals_line_matches_the_rows(self):
        rows = audit_rows()
        counts = {"(a)": 0, "(b)": 0, "(c)": 0}
        for row in rows:
            counts[row[4]] += 1
        self.assertEqual(
            totals_line(),
            (counts["(a)"], counts["(b)"], counts["(c)"]),
            "the doc's totals line does not match the table's rows",
        )

    def test_guard_detects_a_new_call_site_without_a_row(self):
        rows = audit_rows()
        sites = rust_call_sites()
        extra = ("spec_check_ready.rs", 9999)
        sites[extra] = "spec_check"
        self.assertIn(
            f"call site with no table row: {extra[0]}:{extra[1]}",
            disagreements(rows, sites),
        )

    def test_guard_detects_a_stale_row(self):
        rows = audit_rows()
        sites = rust_call_sites()
        stale = (999, "post_merge.rs", 9999, "post_merge", "(b)")
        self.assertIn(
            "table row with no call site: post_merge.rs:9999",
            disagreements(rows + [stale], sites),
        )

    def test_guard_detects_a_drifted_line_number(self):
        rows = audit_rows()
        sites = rust_call_sites()
        drifted = []
        for row in rows:
            filename, lineno, fn, klass = row[1], row[2], row[3], row[4]
            drifted.append((row[0], filename, lineno + 1, fn, klass))
        problems = disagreements(drifted, sites)
        self.assertTrue(
            any("call site with no table row" in p for p in problems),
            problems,
        )
        self.assertTrue(
            any("table row with no call site" in p for p in problems),
            problems,
        )


if __name__ == "__main__":
    unittest.main()
