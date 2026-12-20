#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import threading
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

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
from agents.lib.tasks_api_auth import auth_headers

from agents.lib.tasks_api_base_url import validate_base_url

SCRIPT_DIR = Path(__file__).resolve().parent
FEATURE_TASK_PIPELINE = SCRIPT_DIR / "feature-task.lobster.yaml"

# Lobster subprocess timeout (raised above DEFAULT_TIMEOUT_SECONDS=25s for W37 A3
# main.rs god-file carve tasks — task 9b10c65a has 10+ delivery PRs and a large
# comment history that consistently exceeds 25s on the lobster subprocess).
# Tracked in brain/state/lox-incident-state.json slug (canonical; agents/lox/state/lox-incident-state.json is the iCloud-zone-failure fallback per the file's _meta)
# `task-lobsters-cron-runner-termination-2026-09-13`. Per-rowan review on PR #660:
# "keep agents/lib shared default at 25s because heartbeat/interactive callers still
# rely on the 5s margin below a 30s parent timeout; apply a named 45s timeout
# explicitly to the feature-task runner safe_popen Lobster call, which is the
# incident-specific source of truth".
LOBSTER_SUBPROCESS_TIMEOUT_SECONDS: float = 45.0
CODE_TASK_PIPELINE = SCRIPT_DIR / "code-task.lobster.yaml"
# A task-level Lobster process returns this marker when external GitHub
# evidence is unavailable. The batch runner must stop the sweep: continuing
# other tasks would issue more requests against the same exhausted budget and
# could turn the same infrastructure failure into task-state mutations.
EXTERNAL_EVIDENCE_ABORT_MARKER = "[feature-task-run-abort]"
# Kept for backwards compatibility with any caller that imports `PIPELINE`.
PIPELINE = FEATURE_TASK_PIPELINE
CODEBASE_REPO = SCRIPT_DIR.parent.parent.parent
_ff_env = os.environ.get("FEATURE_FACTORY_REPO")
FEATURE_FACTORY_REPO = Path(_ff_env) if _ff_env else None
REPO = FEATURE_FACTORY_REPO if (FEATURE_FACTORY_REPO and FEATURE_FACTORY_REPO.exists()) else CODEBASE_REPO
_workspace_env = os.environ.get("OPENCLAW_WORKSPACE_ROOT")
if _workspace_env:
    WORKSPACE_ROOT = Path(_workspace_env)
else:
    WORKSPACE_ROOT = CODEBASE_REPO.parents[1] if len(CODEBASE_REPO.parents) > 1 else CODEBASE_REPO.parent
DEFAULT_BASE_URL = "http://localhost:4001/api/v1"
PATH_PREFIXES = [
    str(Path.home() / ".cargo" / "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
]


def _load_dotenv_token(key: str) -> str:
    dotenv = Path.home() / ".openclaw" / ".env"
    try:
        for line in dotenv.read_text().splitlines():
            if line.startswith(f"{key}="):
                return line.split("=", 1)[1].strip()
    except Exception:
        pass
    return ""


def workflow_env() -> dict[str, str]:
    env = os.environ.copy()
    existing_path = env.get("PATH", "")
    path_parts = [path for path in PATH_PREFIXES if Path(path).exists()]
    if existing_path:
        path_parts.append(existing_path)
    env["PATH"] = os.pathsep.join(path_parts)
    # Feature-task GitHub reads use Quinn's explicitly configured CLI identity.
    # The shared agents/lib/github-cli.sh wrapper owns token/proxy cleanup for
    # the Rust worker; keep that policy in one place.
    configured_gh_dir = env.get("FEATURE_TASK_GH_CONFIG_DIR", "~/.config/gh-quinn")
    env["GH_CONFIG_DIR"] = str(Path(configured_gh_dir).expanduser())
    env["OPENCLAW_GH_WRAPPER"] = str(REPO / "agents" / "lib" / "github-cli.sh")
    # The Rust worker needs Quinn's authenticated Tasks API credential for
    # status, attention-owner, and workflow-handoff PATCHes. Cron environments
    # expose the per-agent name, while the worker's stable interface is the
    # generic TASKS_API_APPROVAL_TOKEN. Copy the explicit Quinn credential
    # into that child-only name; never substitute the lobster service token,
    # which is intentionally limited to the lobster's own API operations.
    if not env.get("TASKS_API_APPROVAL_TOKEN"):
        quinn_token = env.get("QUINN_TASKS_API_APPROVAL_TOKEN")
        if quinn_token:
            env["TASKS_API_APPROVAL_TOKEN"] = quinn_token
        else:
            token = _load_dotenv_token("TASKS_API_APPROVAL_TOKEN")
            if token:
                env["TASKS_API_APPROVAL_TOKEN"] = token

    # The lobster service credential is separate from Quinn's approval token;
    # hydrate it as well when a cron environment did not inherit it.
    if not env.get("FEATURE_TASK_LOBSTER_TOKEN"):
        token = _load_dotenv_token("FEATURE_TASK_LOBSTER_TOKEN")
        if token:
            env["FEATURE_TASK_LOBSTER_TOKEN"] = token
    # The reconciliation command acts only on Tom's explicit checked marker
    # in a brain spec file, using the dedicated `brain_spec_reconciler`
    # service credential (server-scoped to `spec` only, never `Tom` — see
    # ACTOR_PERMISSIONS in services/tasks-api/src/middleware/approvalAuth.ts).
    # The API still derives actor/permissions and remains the authoritative
    # gate store; this is not the same token as TASKS_API_APPROVAL_TOKEN
    # (Quinn's tech_design-only credential), which the server rejects with
    # APPROVAL_TYPE_FORBIDDEN for `spec` mutations.
    if not env.get("TASKS_API_BRAIN_SPEC_RECONCILER_TOKEN"):
        token = _load_dotenv_token("TASKS_API_BRAIN_SPEC_RECONCILER_TOKEN")
        if token:
            env["TASKS_API_BRAIN_SPEC_RECONCILER_TOKEN"] = token
    return env


def api_get(base_url: str, path: str) -> dict[str, Any]:
    # OpenClaw's local secret-egress proxy (HTTP_PROXY/HTTPS_PROXY) exists
    # only to substitute protected secret sentinels into requests bound for
    # approved *external* destinations. base_url here is always the local
    # Tasks API and never carries a secret sentinel, but urllib's default
    # opener honours the ambient proxy vars unconditionally. The proxy
    # correctly refuses that non-allowlisted local destination with HTTP 502
    # ("Secret egress proxy refused the request."), which is indistinguishable
    # from a real Tasks API outage from this caller's perspective. This is
    # the exact function the "Task Lobsters" cron calls for task discovery
    # on every run (agents/skills/ops/tasks-api/tasks_api_client.py already
    # got this fix on 2026-10-10; this duplicate implementation did not).
    # Confirmed live: every Task Lobsters cron run was still failing here
    # with 502 as of 2026-10-12, well after that earlier fix shipped.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    # The Tasks API is Clerk-gated: every endpoint answers an unauthenticated
    # request with 401 AUTH_REQUIRED, including GET /tasks. This duplicate
    # implementation sent no Authorization header at all, so the feature-task
    # Lobster's discover_tasks() failed with 401 and the Lobster could not
    # list - let alone progress - a single feature or code task.
    # agents.lib.tasks_api_auth is the single resolution order shared with the
    # other callers that used to carry their own unauthenticated urllib copy.
    request = urllib.request.Request(
        base_url.rstrip("/") + path,
        # The discovery read is the feature-task Lobster own operation, so it
        # acts as the Lobster: FEATURE_TASK_LOBSTER_TOKEN, whose actor is
        # feature_task_lobster and whose scope is deliberately narrow
        # (docs/systems/tasks.md). This workflow Rust worker already posts its
        # comments with that same credential. The per-agent credential (auto
        # detected from the runtime) and then the generic one remain fallbacks.
        headers=auth_headers(extra_env_keys=("FEATURE_TASK_LOBSTER_TOKEN",)),
        method="GET",
    )
    with opener.open(request, timeout=20) as response:
        return json.loads(response.read().decode("utf-8"))


def list_tasks(base_url: str, status: str, limit: int) -> list[dict[str, Any]]:
    query = urllib.parse.urlencode({"status": status, "limit": limit})
    payload = api_get(base_url, f"/tasks?{query}")
    data = payload.get("data", [])
    return data if isinstance(data, list) else []


def discover_tasks(base_url: str, limit: int) -> list[dict[str, Any]]:
    """Return every active feature or code task, paired with the pipeline YAML
    that should run for it.

    A task is dispatchable if:
      * `taskType == "feature"` (with or without the `feature-factory` tag),
        routed to `feature-task.lobster.yaml`; or
      * `taskType == "code"`, routed to `code-task.lobster.yaml`.

    Each task is returned exactly once even if it appears in multiple status
    lists.
    """
    tasks: list[dict[str, Any]] = []
    seen: set[str] = set()
    for status in ("open", "ready", "doing", "acceptance"):
        for task in list_tasks(base_url, status, limit):
            tags = task.get("tags") if isinstance(task.get("tags"), list) else []
            task_type = task.get("taskType")
            if task_type == "code":
                pipeline = CODE_TASK_PIPELINE
            elif task_type == "feature" or "feature-factory" in tags:
                pipeline = FEATURE_TASK_PIPELINE
            else:
                continue
            task_id = str(task.get("id") or "")
            if not task_id or task_id in seen:
                continue
            seen.add(task_id)
            task["_pipeline"] = str(pipeline)
            tasks.append(task)
    return tasks


def stream_reader(pipe, prefix: str, sink: list[str]) -> None:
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


def run_workflow(task_id: str, base_url: str, dry_run: bool, pipeline: Path) -> dict[str, Any]:
    args_json = json.dumps(
        {
            "taskId": task_id,
            "tasksApiBaseUrl": base_url,
            "sindustriesRepo": str(REPO),
            "workspaceRoot": str(WORKSPACE_ROOT),
            "dryRun": dry_run,
        }
    )
    cmd = ["lobster", "run", "--mode", "tool", str(pipeline), "--args-json", args_json]
    # W37 A3 carve tasks (e.g. task 9b10c65a) run lobster for >25s; pin an explicit
    # timeout so the per-task subprocess doesn't race the 25s safe_popen default.
    # See LOBSTER_SUBPROCESS_TIMEOUT_SECONDS rationale above.
    proc = safe_popen(
        cmd,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=workflow_env(),
        timeout=LOBSTER_SUBPROCESS_TIMEOUT_SECONDS,
    )
    stdout_lines: list[str] = []
    stderr_lines: list[str] = []
    threads = [
        threading.Thread(target=stream_reader, args=(proc.stdout, f"{task_id}:stdout", stdout_lines)),
        threading.Thread(target=stream_reader, args=(proc.stderr, f"{task_id}:stderr", stderr_lines)),
    ]
    for thread in threads:
        thread.start()
    returncode = proc.wait()
    for thread in threads:
        thread.join()
    stdout = "".join(stdout_lines)
    stderr = "".join(stderr_lines)
    result: dict[str, Any] = {"taskId": task_id, "returncode": returncode, "stdout": stdout, "stderr": stderr}
    if returncode == 0 and stdout.strip():
        try:
            result["envelope"] = json.loads(stdout)
        except json.JSONDecodeError as exc:
            result["error"] = f"Could not parse feature-task JSON envelope: {exc}"
    elif returncode != 0:
        result["error"] = (stderr or stdout or "feature-task run failed").strip()
    return result


def run_brain_spec_approval_reconciliation(base_url: str, dry_run: bool) -> dict[str, Any]:
    cmd = [
        "cargo",
        "run",
        "--manifest-path",
        str(REPO / "agents/workflows/feature-task/Cargo.toml"),
        "--",
        "reconcile-brain-spec-approvals",
        "--base-url",
        base_url,
        "--dry-run",
        str(dry_run).lower(),
        "--workspace-root",
        str(WORKSPACE_ROOT),
    ]
    proc = safe_run(cmd, text=True, capture_output=True, env=workflow_env())
    result: dict[str, Any] = {
        "returncode": proc.returncode,
        "stdout": proc.stdout,
        "stderr": proc.stderr,
    }
    if proc.returncode != 0:
        result["error"] = (proc.stderr or proc.stdout or "brain spec approval reconciliation failed").strip()
        return result
    try:
        result["envelope"] = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        result["error"] = f"Could not parse brain spec approval reconciliation envelope: {exc}"
    return result


def is_external_evidence_abort(result: dict[str, Any]) -> bool:
    error = result.get("error")
    return isinstance(error, str) and EXTERNAL_EVIDENCE_ABORT_MARKER in error


# A task that was archived (soft-deleted) while the sweep was running answers
# GET /tasks/:id with 404 - the single-task route filters `archivedAt: null`.
# That is NOT a workflow failure: the task is gone, so there is nothing to do.
# Without this, one concurrent archival fails the whole sweep and the run
# reports ok:false for every OTHER task that succeeded (2026-12-07: 45 of 46
# tasks were clean and the run still failed).
#
# Both branches below are real, verified text, not fiction - each comes from
# a different stage hitting the same archived task:
#
# - `status code 404`: `load_task`'s GET goes through `api_get` ->
#   `authenticated_api_get_request(...).call()?` (api_client.rs), a bare
#   `ureq::Request::call()` whose `Err(ureq::Error::Status(..))` is NEVER
#   routed through `handle_api_result`/`api_status_error` - it surfaces
#   ureq's own message verbatim. Live-reproduced 2026-12-08 against a
#   nonexistent task id: `cargo run -- load-task --base-url <url> --task-id
#   00000000-0000-0000-0000-000000000000` -> stderr `Error:
#   https://.../tasks/00000000...: status code 404`. No `TASK_NOT_FOUND`
#   anywhere in that text.
# - `404 TASK_NOT_FOUND`: a later stage's WRITE against the same task (e.g.
#   `add_comment`) goes through `handle_api_result`, which on a non-2xx
#   response returns `api_status_error(status, response)` (the structured
#   `ApiStatusError`, reading `/error/code` + `/error/message` from the JSON
#   body) wrapped in `.context("API request failed")`. The Tasks API's 404
#   handler for an archived task answers `{"error":{"code":"TASK_NOT_FOUND",
#   "message":"Task not found"}}` (services/tasks-api/src/routes/tasks.ts),
#   so `ApiStatusError::Display` renders `API returned 404 TASK_NOT_FOUND:
#   Task not found`, and anyhow's Debug chain (what `fn main() -> Result<()>`
#   prints on exit) keeps `TASK_NOT_FOUND` in the captured stderr.
#
# The match requires `404` immediately before `TASK_NOT_FOUND` (not a bare
# `\bTASK_NOT_FOUND\b`) so an unrelated mention of that code elsewhere in a
# long stderr blob - e.g. quoted inside an error from a DIFFERENT task later
# in the same stage - cannot be mistaken for THIS task's own 404.
TASK_ARCHIVED_MARKER = re.compile(r"status code 404|404\s+TASK_NOT_FOUND\b")


def is_task_archived_concurrently(result: dict[str, Any]) -> bool:
    """True when a per-task failure is the task being archived mid-sweep."""
    error = result.get("error")
    return isinstance(error, str) and bool(TASK_ARCHIVED_MARKER.search(error))


def partition_results(
    results: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split per-task results into (errors, skipped).

    A task archived while the sweep was running is SKIPPED, not failed: the
    task is gone, so there is nothing for the workflow to do and nothing to
    report as broken. Every other non-zero result is an error, as before.
    """
    skipped = [result for result in results if is_task_archived_concurrently(result)]
    skipped_ids = {id(result) for result in skipped}
    errors = [
        result
        for result in results
        if id(result) not in skipped_ids
        and (result.get("returncode") != 0 or result.get("error"))
    ]
    return errors, skipped


def main() -> int:
    parser = argparse.ArgumentParser(description="Run one feature-task workflow pass for every active feature task")
    parser.add_argument("--base-url", default=None)
    parser.add_argument("--limit", type=int, default=100)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    # Fail closed on a base URL that is not a usable URL. An UNEXPANDED
    # TEMPLATE ("${tasks_api_base_url}") reaches urllib as a literal and
    # urllib answers "unknown url type: ${tasks_api_base_url}" - a message
    # that names neither the variable nor the cause, so the run reads like a
    # network fault instead of a substituted-in-the-wrong-place placeholder.
    # This check runs before any request, and it covers the env-derived
    # default as well as an explicitly passed --base-url.
    #
    # An EXPLICIT --base-url gets its OWN message: the operator who passed
    # the flag did not come from ~/.openclaw/.env, so a message that tells
    # them to edit that file sends them to the wrong place.
    explicit_base_url = args.base_url
    base_url = (
        explicit_base_url
        if explicit_base_url is not None
        else os.environ.get("TASKS_API_BASE_URL", DEFAULT_BASE_URL)
    )
    args.base_url = validate_base_url(
        base_url,
        source="--base-url" if explicit_base_url is not None else "TASKS_API_BASE_URL",
    )

    reconciliation = run_brain_spec_approval_reconciliation(args.base_url, args.dry_run)
    tasks = discover_tasks(args.base_url, args.limit)
    results: list[dict[str, Any]] = []
    aborted_after_task: str | None = None
    for task in tasks:
        result = run_workflow(
            str(task["id"]),
            args.base_url,
            args.dry_run,
            Path(task["_pipeline"]),
        )
        results.append(result)
        if is_external_evidence_abort(result):
            aborted_after_task = str(task["id"])
            break
    # A task archived while the sweep was running is skipped, not failed.
    errors, skipped = partition_results(results)
    if (
        reconciliation.get("returncode") != 0
        or reconciliation.get("error")
    ):
        errors.insert(0, reconciliation)
    pipelines = sorted({task.get("_pipeline", str(PIPELINE)) for task in tasks})
    print(
        json.dumps(
            {
                "ok": not errors,
                "pipelines": pipelines,
                "count": len(tasks),
                "aborted": aborted_after_task is not None,
                "abortedAfterTaskId": aborted_after_task,
                "brainSpecApprovalReconciliation": reconciliation,
                "skipped": skipped,
                "skippedCount": len(skipped),
                "results": results,
                "errors": errors,
            },
            indent=2,
        )
    )
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
