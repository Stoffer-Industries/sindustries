#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import threading
from pathlib import Path

# Bootstrap `agents.lib` so `from agents.lib import safe_run` works under plain
# `python3 <this>.py` invocations. Walks up from `__file__` looking for a
# directory containing `agents/lib/`.
import sys as _sys
from pathlib import Path as _p
_w = next(
    (a for a in [_p(__file__).resolve().parent, *_p(__file__).resolve().parents]
     if (a / "agents" / "lib").is_dir()), None)
if _w is not None and str(_w) not in _sys.path:
    _sys.path.insert(0, str(_w))
del _sys, _p, _w

from agents.lib import safe_popen, safe_run

SCRIPT_DIR = Path(__file__).resolve().parent
SCRIPTS_DIR = SCRIPT_DIR / "scripts"
PIPELINE = SCRIPT_DIR / "content-task.lobster.yaml"
CODEBASE_REPO = SCRIPT_DIR.parent.parent.parent
REPO = Path(os.environ.get("SINDUSTRIES_REPO") or CODEBASE_REPO)

# Lobster subprocess timeout (raised above DEFAULT_TIMEOUT_SECONDS=25s for the
# content-task lobster — the 2026-10-25 task-lobsters cron tick raced that bound
# and killed the wrapper with subprocess.TimeoutExpired after 25.0s).
# The content lobster needs ~22-24s for a single task, so the shared 25s default
# left only ~2s of headroom; a run that overran it raised TimeoutExpired inside
# run_workflow(), so run.py died with a traceback and exited 1 *even though the
# lobster subprocess had already completed and written a valid `ok: true`
# envelope*. The runner therefore reported a failure for a successful run.
#
# The feature-task runner already solved this exact class and is the precedent
# to copy: agents/workflows/feature-task/run.py pins a named 45s timeout on its
# safe_popen Lobster call, with a comment naming the incident it came from
# (`task-lobsters-cron-runner-termination-2026-09-13`). Per-rowan review on
# PR #660: "keep agents/lib shared default at 25s because heartbeat/interactive
# callers still rely on the 5s margin below a 30s parent timeout; apply a named
# timeout explicitly to the runner safe_popen Lobster call, which is the
# incident-specific source of truth".
LOBSTER_SUBPROCESS_TIMEOUT_SECONDS: float = 45.0

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from common import dump_json, github_cli_env, list_tasks_degraded, log_debug  # noqa: E402


def _stream_reader(pipe, prefix: str, sink: list[str]) -> None:
    try:
        for line in iter(pipe.readline, ""):
            if not line:
                break
            sink.append(line)
            text = line.rstrip("\n")
            if text:
                print(f"[{prefix}] {text}", file=sys.stderr, flush=True)
    finally:
        pipe.close()


def run_workflow(task_id: str, capacity_limit: int) -> dict:
    args_json = json.dumps(
        {"taskId": task_id, "ivyCapacityLimit": capacity_limit, "sindustriesRepo": str(REPO)}
    )
    cmd = ["lobster", "run", "--mode", "tool", str(PIPELINE), "--args-json", args_json]
    log_debug("starting content-task pass for " + task_id)
    env = github_cli_env()
    proc = safe_popen(
        cmd,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        timeout=LOBSTER_SUBPROCESS_TIMEOUT_SECONDS,
    )
    stdout_lines: list[str] = []
    stderr_lines: list[str] = []
    stdout_thread = threading.Thread(target=_stream_reader, args=(proc.stdout, f"{task_id}:stdout", stdout_lines))
    stderr_thread = threading.Thread(target=_stream_reader, args=(proc.stderr, f"{task_id}:stderr", stderr_lines))
    stdout_thread.start()
    stderr_thread.start()
    returncode = proc.wait()
    stdout_thread.join()
    stderr_thread.join()
    stdout = "".join(stdout_lines)
    stderr = "".join(stderr_lines)
    result = {"taskId": task_id, "returncode": returncode, "stdout": stdout, "stderr": stderr}
    if returncode == 0 and stdout.strip():
        try:
            result["envelope"] = json.loads(stdout)
        except json.JSONDecodeError as exc:
            result["error"] = f"Could not parse content-task JSON envelope: {exc}"
    elif returncode != 0:
        result["error"] = (stderr or stdout or "content-task run failed").strip()
    return result


def discover_tasks(limit: int) -> list[dict]:
    tasks: list[dict] = []
    seen: set[str] = set()
    for state in ["open", "ready", "doing", "acceptance"]:
        for task in list_tasks_degraded(limit=limit, status=state):
            if task.get("taskType") != "content":
                continue
            task_id = str(task.get("id") or "")
            if task_id and task_id not in seen:
                seen.add(task_id)
                tasks.append(task)
    return tasks


def main() -> int:
    parser = argparse.ArgumentParser(description="Run one content-task workflow pass for every active content task")
    parser.add_argument("--limit", type=int, default=100)
    parser.add_argument("--capacity-limit", type=int, default=1)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    tasks = discover_tasks(args.limit)
    results = [run_workflow(str(task["id"]), args.capacity_limit) for task in tasks if task.get("id")]
    errors = [result for result in results if result.get("returncode") != 0 or result.get("error")]
    dump_json({"ok": not errors, "pipeline": str(PIPELINE), "count": len(tasks), "results": results, "errors": errors})
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
