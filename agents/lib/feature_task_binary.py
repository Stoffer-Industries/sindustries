"""Shared freshness-checked resolver for the `feature-task` Rust binary.

Two call sites each answered "is the `feature-task` binary current with the
source tree?" independently, and disagreed:

  - `agents/evals/graders.py` scanned `src/**/*.rs` only and accepted a
    `debug` OR `release` profile.
  - the tasks-api mint path (`agents/skills/ops/tasks-api/tasks_api_client.py`)
    scanned `.rs` files anywhere under the crate plus `Cargo.toml` and
    `Cargo.lock`, and accepted only `release`.

A `Cargo.lock` dependency bump changes no `.rs` file, so the grader's rule
called a pre-bump binary current while the mint path's rule called it stale.
Two answers to the same question drift from each other by construction; this
module is the one answer both callers use (task c7940d1e / PR #1307 review).
"""

from __future__ import annotations

import pathlib
from typing import Callable

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
FEATURE_TASK_MANIFEST = REPO_ROOT / "agents" / "workflows" / "feature-task" / "Cargo.toml"

# The files that determine what the crate's binary computes. Scoped
# deliberately to `src/**/*.rs` plus the two manifest files directly under
# the crate root - NOT a walk of the whole crate directory minus a
# denylist. `target/` can be gigabytes (a debug build cache): walking it on
# every mint/grade costs orders of magnitude more than scanning the real
# source files. Measured on the canonical checkout, 2026-12-23: a
# denylist-based walk visited 50,852 paths in 697 ms against a 1.2 GB,
# 50,808-file `target/` tree; the scoped scan below visits 44 real source
# files in 0.3 ms - roughly 2000x.
_MANIFEST_NAMES = ("Cargo.toml", "Cargo.lock")

OnStale = Callable[[pathlib.Path, float, float], None]


def feature_task_manifest() -> pathlib.Path:
    """Path to the `feature-task` crate's `Cargo.toml`."""
    return FEATURE_TASK_MANIFEST


def feature_task_source_mtime(crate_dir: pathlib.Path) -> float:
    """Newest mtime across the crate's sources, or `0.0` when none exist.

    Scoped to `src/**/*.rs` plus `Cargo.toml` and `Cargo.lock` directly
    under `crate_dir` - see the module docstring for why that scope, not a
    directory walk with an ignore list.

    The binary is compared against the source it WOULD BE BUILT FROM - the
    checkout a `cargo run` fallback uses - not against git history. A
    lagging checkout is a different problem (and it lags the Lobster's own
    `cargo run` identically), so comparing against history here would turn
    a lagging checkout into a rebuild on every single mint/grade.
    """
    sources: list[pathlib.Path] = list((crate_dir / "src").rglob("*.rs"))
    for name in _MANIFEST_NAMES:
        candidate = crate_dir / name
        if candidate.exists():
            sources.append(candidate)
    newest = 0.0
    for path in sources:
        try:
            newest = max(newest, path.stat().st_mtime)
        except OSError:
            continue
    return newest


def feature_task_binary(
    crate_dir: pathlib.Path | None = None,
    *,
    profiles: tuple[str, ...] = ("release",),
    on_stale: OnStale | None = None,
) -> pathlib.Path | None:
    """Return a `feature-task` binary that is current with the source tree.

    Checks each profile in `profiles`, in order, and returns the first one
    that EXISTS and is at least as new as the newest source file.
    `profiles=("debug", "release")` matches the eval grader's preference;
    `profiles=("release",)` (the default) matches the mint path's - the
    mint path only ever builds the release profile, so a debug binary there
    would be a leftover from unrelated local work, not a candidate.

    FAILS CLOSED when no source file is discoverable at all
    (`feature_task_source_mtime` returns `0.0`): a crate with no source is
    a broken checkout, not a current binary. The previous two
    implementations both treated `source_mtime == 0.0` as "fresh" (any
    existing binary's mtime is `>= 0.0`), which is the same defect class
    this module exists to close, left open for the one checkout state that
    should never be trusted.

    `on_stale(binary_path, binary_mtime, source_mtime)`, when given, is
    called once for each existing-but-stale candidate BEFORE the loop
    continues to the next profile - the caller decides whether and how to
    report it (the mint path writes a stderr note; the eval grader stays
    silent, matching its pre-existing behaviour).
    """
    crate_dir = crate_dir or FEATURE_TASK_MANIFEST.parent
    source_mtime = feature_task_source_mtime(crate_dir)
    if source_mtime <= 0:
        return None
    for profile in profiles:
        candidate = crate_dir / "target" / profile / "feature-task"
        if not candidate.exists():
            continue
        try:
            binary_mtime = candidate.stat().st_mtime
        except OSError:
            continue
        if binary_mtime >= source_mtime:
            return candidate
        if on_stale is not None:
            on_stale(candidate, binary_mtime, source_mtime)
    return None
