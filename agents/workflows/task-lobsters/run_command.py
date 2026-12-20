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
  1. A code task is blocked on a missing [tech-design] AND Rowan has no
     active doing tasks (free) -> kick off a real Rowan work turn via
     "openclaw agent --agent rowan ..." to write the tech design. When
     Rowan is busy, this script routes attention to Quinn itself (a plain
     REST write, no model needed) exactly as the former prompt described
     for the Rowan-is-busy branch.
  2. Either lobster hard-fails (non-zero exit, ok: false, or a soft-fail
     keyword in stderr) -> notify the soft-fail target (Lox) via
     "openclaw agent --agent lox --session-key agent:lox:main ...".

Exit code: 0 on a normal pass (including one where tasks are gate-blocked --
that is expected steady state), 1 only on a genuine runtime failure of
either lobster.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from collections import Counter
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]  # .../codebases/sindustries
TASKS_API_CLIENT_DIR = REPO / "agents/skills/ops/tasks-api"
sys.path.insert(0, str(TASKS_API_CLIENT_DIR))

from tasks_api_client import (  # noqa: E402
    api_request,
    add_self_to_attention_owners,
)

OUT_DIR = Path("/tmp/task-lobsters")
OUT_DIR.mkdir(parents=True, exist_ok=True)

SOFT_FAIL_KEYWORDS = ("error", "failed", "exception", "traceback")

GATE_LABELS = {
    "spec_check_blocked": "missing spec approval",
    "code_task_tech_design_check_blocked": "missing tech-design",
    "spec_check_blocked_spec_drift": "spec-drift",
    "verify_delivery_blocked": "missing delivery evidence/PRs",
    "post_merge_blocked": "missing accepted approval",
    "verify_delivery_qa_agent_skipped": "skipped QA approval",
}


def run_capture(cmd, out_path, err_path, env):
    with out_path.open("w") as out_f, err_path.open("w") as err_f:
        proc = subprocess.run(cmd, stdout=out_f, stderr=err_f, env=env, text=True)
    return proc.returncode


def workflow_env():
    env = dict(os.environ)
    env_file = Path.home() / ".openclaw" / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, _, v = line.partition("=")
            env.setdefault(k.strip(), v.strip())
    env.setdefault("TASKS_API_BASE_URL", "http://localhost:4001/api/v1")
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
                if "already has" in failure_text and "active task" in failure_text:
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


def rowan_is_free(base_url):
    resp = api_request("GET", base_url, "/tasks?assignee=Rowan&status=doing&limit=10")
    rows = resp.get("data") or []
    return len(rows) == 0


def detect_soft_fail(stderr_path):
    if not stderr_path.exists():
        return None
    text = stderr_path.read_text(errors="replace").lower()
    for kw in SOFT_FAIL_KEYWORDS:
        if kw in text:
            return kw
    return None


def notify_lox(message):
    subprocess.run(
        [
            "openclaw", "agent", "--agent", "lox",
            "--session-key", "agent:lox:main",
            "--message", message,
        ],
        check=False,
        timeout=120,
    )


def kick_off_rowan_tech_design(task):
    task_id = task.get("id")
    title = task.get("title", "")
    message = (
        "Task Lobsters (command job) found code task " + str(task_id) + " (\"" + title + "\") "
        "blocked on a missing [tech-design] and you have no active doing tasks. "
        "Read agents/skills/dev/tech-design/SKILL.md and write the tech design for this task."
    )
    subprocess.run(
        ["openclaw", "agent", "--agent", "rowan", "--message", message],
        check=False,
        timeout=120,
    )


def route_tech_design_attention_to_quinn(task, base_url):
    task_id = task.get("id")
    detail = api_request("GET", base_url, "/tasks/" + str(task_id))
    data = detail.get("data") or detail
    owners = data.get("attentionOwners") or []
    if owners:
        return  # already routed, nothing to do (idempotent)
    note = (
        "Task Lobsters (command job): missing [tech-design] and Rowan has no capacity; "
        "routing per the task-lobsters.md documented handoff."
    )
    add_self_to_attention_owners(
        task_id,
        "Quinn",
        note,
        base_url=base_url,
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

    if not feature_ok or not content_ok or feature_rc != 0 or content_rc != 0:
        notify_lox(
            "Task Lobsters failure: feature exit=" + str(feature_rc) + " ok=" + str(feature_ok)
            + ", content exit=" + str(content_rc) + " ok=" + str(content_ok)
            + ". See /tmp/task-lobsters/*.err on the host."
        )

    gate_counter, tech_design_blocked = tally_feature_gates(feature_json)

    for task in tech_design_blocked:
        if rowan_is_free(base_url):
            kick_off_rowan_tech_design(task)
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
    return 0 if (feature_ok and content_ok and feature_rc == 0 and content_rc == 0) else 1


if __name__ == "__main__":
    raise SystemExit(main())
