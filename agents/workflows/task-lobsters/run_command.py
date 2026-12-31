#!/usr/bin/env python3
"""Deterministic replacement for the Task Lobsters agentTurn cron.

Runs the Feature Factory and Content Task workflow lobsters exactly as the
former agent-turn prompt (agents/crons/prompts/task-lobsters.md) did, then
builds the same kind of gate-breakdown summary PURELY from the structured
JSON each lobster already emits -- no model judgment is needed for the
common-path report, because every per-task gate verdict already carries a
machine-readable actionTaken code and a failures[] reason list.

Model cost is incurred ONLY on two exception branches, both rare in
practice:
  1. A code task is blocked on a missing [tech-design] AND Rowan has spare
     doing-task capacity -> kick off a real Rowan work turn via
     "openclaw agent --agent rowan ..." to write the tech design, launched
     in the BACKGROUND (fire-and-forget) rather than blocking this cron for
     the turn's duration. Capacity is computed ONCE before the loop and
     decremented per task started, so N blocked tasks cannot start more
     turns than Rowan actually has room for. When capacity runs out, this
     script routes attention to Quinn instead (a plain REST write plus an
     audit comment, no model needed) exactly as the former prompt described
     for the Rowan-is-busy branch.
  2. Either lobster hard-fails (non-zero exit, ok: false, or a genuine
     soft-fail signal in stderr -- excluding the runner's own mirrored
     stdout, which legitimately contains words like "error" and "failed"
     as ordinary task prose) -> notify the soft-fail target (Lox) via
     "openclaw agent --agent lox --session-key agent:lox:main ...", also
     launched in the background.

Exit code: 0 on a normal pass (including one where tasks are gate-blocked --
that is expected steady state), 1 only on a genuine runtime failure of
either lobster.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]  # .../codebases/sindustries
TASKS_API_CLIENT_DIR = REPO / "agents/skills/ops/tasks-api"
sys.path.insert(0, str(TASKS_API_CLIENT_DIR))

from tasks_api_client import (  # noqa: E402
    api_request,
    reconcile_attention_owners,
)

OUT_DIR = Path("/tmp/task-lobsters")
OUT_DIR.mkdir(parents=True, exist_ok=True)

# Keywords that mean a GENUINE runtime failure when they appear in the
# runner's OWN stderr output -- never when they appear inside a task's
# mirrored stdout, which the runner embeds under a "[<taskId>:stdout]"
# prefix (agents/crons/prompts/task-lobsters.md records this mirroring) and
# which legitimately contains this prose as ordinary task content (measured
# on a healthy 2026-12-17 run: 122 "error", 88 "failed", 22 "exception", 2
# "traceback" matches, none of them a real failure -- the 2026-08-10
# "no bookmarks" regression is the same substring-trigger-over-healthy-
# -output class this exclusion exists to prevent).
SOFT_FAIL_KEYWORDS = ("error", "failed", "exception", "traceback")
_MIRRORED_STDOUT_LINE = re.compile(r"^\[[^\]]+:stdout\]")

GATE_LABELS = {
    "spec_check_blocked": "missing spec approval",
    "code_task_tech_design_check_blocked": "missing tech-design",
    "spec_check_blocked_spec_drift": "spec-drift",
    "verify_delivery_blocked": "missing delivery evidence/PRs",
    "post_merge_blocked": "missing accepted approval",
    "verify_delivery_qa_agent_skipped": "skipped QA approval",
}

# The Rust lobster (agents/workflows/feature-task/src/lobster_state.rs,
# implementer_doing_capacity_failures) emits this EXACT sentence shape as
# plain prose -- there is no structured gate code for it in the JSON
# envelope, so this regex is the single point of coupling to that Rust
# source. Anchored to the full numeric structure ("N active task(s) ...
# (limit N)"), not just "already has" + "active task", so a future reword
# that drops the word "already" (say) fails this match LOUDLY (falls into
# "manual blocks", which a human will notice in the summary) rather than
# silently keeping a stale substring match that happens to still fire.
# If lobster_state.rs's message format changes, update this regex to match.
_ROWAN_CAPACITY_RE = re.compile(
    r"already has \d+ active task\(s\) in `doing` \(limit \d+\)"
)

# Rowan's own doing-task capacity ceiling (lobster_state.rs's
# IMPLEMENTER_DOING_CAPACITY). Duplicated here rather than read from the
# Rust source because this script has no Rust toolchain dependency; the
# \`_ROWAN_CAPACITY_RE\` match above is what notices if the two values drift.
ROWAN_DOING_CAPACITY = 2


def run_capture(cmd, out_path, err_path, env):
    with out_path.open("w") as out_f, err_path.open("w") as err_f:
        proc = subprocess.run(cmd, stdout=out_f, stderr=err_f, env=env, text=True)
    return proc.returncode


def workflow_env():
    """Build the subprocess environment from `~/.openclaw/.env`.

    Strips one layer of matching quotes from each value: five keys in that
    file are double-quoted today (VERCEL_TOKEN, CLOUDFLARE_API_TOKEN,
    FLY_API_TOKEN, no_proxy, NO_PROXY), and a hand-rolled `KEY=VALUE` split
    does not strip them -- re-exporting `"foo"` with the literal quote
    characters intact breaks anything that reads the var expecting a bare
    value (e.g. a URL env var that happened to be quoted would break every
    API call on it).

    Sets `OPENCLAW_AGENT_ID=quinn` by default so Tasks API writes this
    script makes (the attention-owner routing and comment below) are
    attributed to a named actor rather than the generic fallback token --
    this cron runs under Quinn's operational ownership
    (`agent:quinn:cron:...` is its session), and `api_request`'s credential
    resolution reads `OPENCLAW_AGENT_ID`/`AGENT_ID` to pick the per-agent
    token (task 0719a8e3: the tasks-api derives the audit actor from the
    token actually used, not from an unauthenticated default).
    """
    env = dict(os.environ)
    env_file = Path.home() / ".openclaw" / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, _, v = line.partition("=")
            k = k.strip()
            v = v.strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
                v = v[1:-1]
            env.setdefault(k, v)
    env.setdefault("TASKS_API_BASE_URL", "http://localhost:4001/api/v1")
    env.setdefault("OPENCLAW_AGENT_ID", "quinn")
    return env


def tally_feature_gates(feature_json):
    """Return (actionTaken counter, list of code_task_tech_design_check_blocked tasks)."""
    counter = Counter()
    tech_design_blocked = []
    for result in feature_json.get("results", []):
        envelope = result.get("envelope") or {}
        for item in envelope.get("output") or []:
            action = item.get("actionTaken")
            if action is None:
                continue
            if action in ("code_task_ready_checks_blocked", "ready_checks_blocked"):
                failures = item.get("failures")
                failure_text = " ".join(failures) if isinstance(failures, list) else ""
                if _ROWAN_CAPACITY_RE.search(failure_text):
                    counter["Rowan capacity"] += 1
                else:
                    counter["manual blocks"] += 1
                continue
            label = GATE_LABELS.get(action)
            if label:
                counter[label] += 1
            else:
                counter["other (" + str(action) + ")"] += 1
            if action == "code_task_tech_design_check_blocked":
                task = item.get("task") or {}
                tech_design_blocked.append(task)
    return counter, tech_design_blocked


def format_gate_summary(counter):
    if not counter:
        return "no gate blockers"
    parts = [str(count) + " " + label for label, count in counter.most_common()]
    singles = [p for p in parts if p.startswith("1 ")]
    multis = [p for p in parts if not p.startswith("1 ")]
    if singles:
        single_labels = [p[2:] for p in singles]
        if len(single_labels) == 1:
            singles_text = "one each for " + single_labels[0]
        else:
            singles_text = "one each for " + ", ".join(single_labels[:-1]) + ", and " + single_labels[-1]
        return ", ".join(multis + [singles_text]) if multis else singles_text
    return ", ".join(multis)


def rowan_capacity(base_url, limit=ROWAN_DOING_CAPACITY):
    """Rowan's REMAINING doing-task capacity, not a free/busy boolean.

    The gate this mirrors (lobster_state.rs's implementer_doing_capacity_
    failures) allows up to `limit` concurrent doing tasks, not zero -- a
    boolean "is Rowan free" that returns False the moment Rowan has even
    ONE doing task routes every subsequent blocked task to Quinn even when
    the real gate would still accept more work. Computed ONCE per cron
    pass and decremented by the caller as turns are started, so N blocked
    tasks cannot start more concurrent Rowan turns than this number allows
    (the guard was previously re-evaluated per task with no memory of
    turns the loop itself had already started).
    """
    resp = api_request("GET", base_url, "/tasks?assignee=Rowan&status=doing&limit=10")
    rows = resp.get("data") or []
    return max(0, limit - len(rows))


def _mirrored_stdout_excluded(text):
    """Drop every line the runner tagged as a task's own mirrored stdout.

    The runner mirrors each task's stdout into stderr with a
    "[<taskId>:stdout]" prefix so progress is visible while it runs
    (agents/crons/prompts/task-lobsters.md). That mirrored content is
    ordinary task prose, not the runner's own diagnostic output, and it
    routinely contains words like "error" and "failed" on a perfectly
    healthy run -- scanning it for soft-fail keywords would fire on every
    run, healthy or not.
    """
    return "\n".join(
        line for line in text.splitlines() if not _MIRRORED_STDOUT_LINE.match(line)
    )


def detect_soft_fail(stderr_path):
    """A soft-fail keyword in the runner's OWN stderr -- never in a task's
    mirrored stdout (see `_mirrored_stdout_excluded`). Returns the matched
    keyword, or None."""
    if not stderr_path.exists():
        return None
    text = _mirrored_stdout_excluded(stderr_path.read_text(errors="replace")).lower()
    for kw in SOFT_FAIL_KEYWORDS:
        if kw in text:
            return kw
    return None


def _launch_agent_turn(args, label):
    """Fire-and-forget launch of a background agent turn.

    Never blocks the cron for the turn's duration -- the former prompt
    said to "spawn Rowan as a background subagent"; a blocking
    `subprocess.run` with a short Python-level timeout does the opposite
    (it both blocks AND can SIGKILL a turn that legitimately needs
    minutes). The CLI's own `--timeout` flag bounds the turn's wall clock
    instead; this function does not wait for it to elapse.

    Returns True once the process has been launched (not that the turn
    itself succeeds -- this never waits to find out). Returns False only
    when STARTING it failed (the `openclaw` binary is missing, or some
    other OS-level launch error), which is reported on stderr rather than
    raised, matching every other degrade-loudly path in this script.
    """
    try:
        subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
        return True
    except (OSError, ValueError) as exc:
        print("note: could not launch " + label + ": " + str(exc), file=sys.stderr)
        return False


def notify_lox(message):
    return _launch_agent_turn(
        [
            "openclaw", "agent", "--agent", "lox",
            "--session-key", "agent:lox:main",
            "--timeout", "1800",
            "--message", message,
        ],
        "Lox soft-fail notification",
    )


def kick_off_rowan_tech_design(task):
    task_id = task.get("id")
    title = task.get("title", "")
    message = (
        "Task Lobsters (command job) found code task " + str(task_id) + " (\"" + title + "\") "
        "blocked on a missing [tech-design] and you have doing-task capacity. "
        "Read agents/skills/dev/tech-design/SKILL.md and write the tech design for this task."
    )
    # A dedicated per-task session key, not Rowan's interactive main
    # session: a cron-driven turn landing in `agent:rowan:main` can
    # interleave with Rowan's own interactive use.
    session_key = "agent:rowan:cron:task-lobsters-tech-design-" + str(task_id)
    return _launch_agent_turn(
        [
            "openclaw", "agent", "--agent", "rowan",
            "--session-key", session_key,
            "--timeout", "2700",
            "--message", message,
        ],
        "Rowan tech-design turn for " + str(task_id),
    )


def route_tech_design_attention_to_quinn(task, base_url):
    """Put Quinn at the FRONT of the attention-owner stack AND leave an
    audit comment.

    Checks whether QUINN SPECIFICALLY is already an owner -- not whether
    the stack is non-empty for any reason. The stack can carry a stale,
    unrelated row (an old Ivy or Lox handoff from a different gate that
    was never cleared); treating ANY existing owner as "already routed"
    would silently block the tech-design handoff forever behind noise
    that has nothing to do with this gate.

    Quinn must be the ACTIONABLE owner for THIS gate -- the attention-owner
    stack's position 0 is "the current actionable owner"
    (agents/skills/ops/attention-owner-routing/SKILL.md), so merely
    APPENDING Quinn behind an existing, possibly stale or non-actionable
    owner would leave that unrelated row blocking at position 0 while
    Quinn's row sits inertly behind it -- the handoff would exist in the
    stack but never actually become actionable. This writes the COMPLETE
    ordered stack explicitly via the reason-bearing reconcile endpoint
    (the skill's documented path for a cross-agent attention-owner write
    that must control ordering, not the single-owner add path, whose
    resulting position this script does not rely on): Quinn first, every
    genuine existing owner preserved immediately after her, so a real,
    still-live unrelated handoff is not silently dropped -- only
    reordered behind the gate that needs Quinn now.

    The former prompt's instruction was two actions, not one: "use the
    Tasks API attention-owner helper to add Quinn while preserving the
    existing ordered stack, THEN leave an audit comment on the task." The
    attention-owner write alone is not visible in the task's comment
    history.
    """
    task_id = task.get("id")
    detail = api_request("GET", base_url, "/tasks/" + str(task_id))
    data = detail.get("data") or detail
    owners = list(data.get("attentionOwners") or [])
    if owners and owners[0] == "Quinn":
        return  # Quinn is already the actionable owner, nothing to do (idempotent)
    note = (
        "Task Lobsters (command job): missing [tech-design] and Rowan has no "
        "spare doing-task capacity; routing per the task-lobsters.md "
        "documented handoff."
    )
    reconcile_attention_owners(
        task_id,
        ["Quinn"] + [owner for owner in owners if owner != "Quinn"],
        note,
        base_url=base_url,
    )
    api_request(
        "POST",
        base_url,
        "/tasks/" + str(task_id) + "/comments",
        {
            "text": (
                "[task-lobsters-command-job] Routed to Quinn: missing "
                "[tech-design] and Rowan has no spare doing-task capacity "
                "(limit " + str(ROWAN_DOING_CAPACITY) + ")."
            ),
        },
    )


def main():
    env = workflow_env()
    base_url = env["TASKS_API_BASE_URL"]

    feature_out, feature_err = OUT_DIR / "feature.json", OUT_DIR / "feature.err"
    feature_rc = run_capture(
        ["python3", str(REPO / "agents/workflows/feature-task/run.py")],
        feature_out, feature_err, env,
    )

    content_out, content_err = OUT_DIR / "content.json", OUT_DIR / "content.err"
    content_rc = run_capture(
        ["python3", str(REPO / "agents/workflows/content-tasks/run.py"), "--json"],
        content_out, content_err, env,
    )

    try:
        feature_json = json.loads(feature_out.read_text())
    except (json.JSONDecodeError, FileNotFoundError) as exc:
        notify_lox("Task Lobsters failure: feature lobster capture unparseable: " + str(exc))
        print("FAILED: feature lobster capture unparseable: " + str(exc))
        return 1

    try:
        content_json = json.loads(content_out.read_text())
    except (json.JSONDecodeError, FileNotFoundError) as exc:
        notify_lox("Task Lobsters failure: content lobster capture unparseable: " + str(exc))
        print("FAILED: content lobster capture unparseable: " + str(exc))
        return 1

    feature_ok = feature_json.get("ok", feature_rc == 0)
    content_ok = content_json.get("ok", content_rc == 0)
    feature_soft_fail = detect_soft_fail(feature_err)
    content_soft_fail = detect_soft_fail(content_err)

    hard_failed = (
        not feature_ok or not content_ok or feature_rc != 0 or content_rc != 0
        or feature_soft_fail is not None or content_soft_fail is not None
    )
    if hard_failed:
        notify_lox(
            "Task Lobsters failure: feature exit=" + str(feature_rc) + " ok=" + str(feature_ok)
            + (" soft-fail=" + feature_soft_fail if feature_soft_fail else "")
            + ", content exit=" + str(content_rc) + " ok=" + str(content_ok)
            + (" soft-fail=" + content_soft_fail if content_soft_fail else "")
            + ". See /tmp/task-lobsters/*.err on the host."
        )

    gate_counter, tech_design_blocked = tally_feature_gates(feature_json)

    capacity = rowan_capacity(base_url)
    for task in tech_design_blocked:
        if capacity > 0 and kick_off_rowan_tech_design(task):
            capacity -= 1
        else:
            route_tech_design_attention_to_quinn(task, base_url)

    gate_summary = format_gate_summary(gate_counter)
    feature_count = feature_json.get("count", 0)
    feature_skipped = feature_json.get("skippedCount", 0)
    feature_errors = feature_json.get("errors") or []

    summary = (
        "Feature lobster exit " + str(feature_rc) + " (ok=" + str(feature_ok).lower() + "): "
        + str(feature_count) + " tasks, " + str(feature_skipped) + " skipped, "
        + ("no top-level errors" if not feature_errors else str(len(feature_errors)) + " top-level errors") + ". "
        + "Task gates: " + gate_summary + ". "
        + "Content lobster exit " + str(content_rc) + " (ok=" + str(content_ok).lower() + "): "
        + str(content_json.get("count", 0)) + " task" + ("" if content_json.get("count", 0) == 1 else "s") + ", "
        + str(len(content_json.get("errors") or [])) + " errors."
    )
    print(summary)
    return 0 if not hard_failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
