#!/usr/bin/env python3
"""Minimal Tasks API client for workspace automations.

Usage examples:
  python3 scripts/tasks_api_client.py list --limit 50
  python3 scripts/tasks_api_client.py create --title "Test" --priority high
  python3 scripts/tasks_api_client.py patch --id <task-id> --status doing
  python3 scripts/tasks_api_client.py list --workflow-gate-owner Quinn
  python3 scripts/tasks_api_client.py list --attention-owner Tom
  python3 scripts/tasks_api_client.py approve --id <task-id> --type tech_design
  python3 scripts/tasks_api_client.py revoke-approval --id <task-id> --type tech_design
  python3 scripts/tasks_api_client.py archive --id <task-id>

TASKS_API_BASE_URL is required and is read from the environment. It is the live
route, owned by `~/.openclaw/.env`; the prodlike origin is a local-dev fallback
only, so a caller running inside the OpenClaw runtime inherits the live route
from that file rather than pinning prodlike here.
"""

# Agent-driven attention-owner writes must use the reason-bearing reconcile or
# single-owner endpoint; the legacy PATCH flags are retained only for explicit
# compatibility/manual use and can create rows without actor/reason metadata.

from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
import urllib.parse
import urllib.request


_SUPPORTED_AGENT_IDS = frozenset({"quinn", "rowan", "ash", "ivy", "lox", "vara"})


def feature_task_manifest() -> pathlib.Path:
    """Path to the Rust ``feature-task`` crate that owns the evidence check.

    The mechanical AC-evidence check has exactly ONE implementation — the Rust
    ``ac_parsing::mechanical_evidence_failures``. This client does not
    reimplement it in Python; it invokes the real thing and forwards the
    attestation it prints (design decision D1, task ad8346ee).
    """
    # <repo>/agents/skills/ops/tasks-api/tasks_api_client.py -> <repo>
    repo = pathlib.Path(__file__).resolve().parents[4]
    return repo / "agents" / "workflows" / "feature-task" / "Cargo.toml"


def feature_task_binary() -> pathlib.Path | None:
    """Path to a prebuilt ``feature-task`` release binary, if one exists.

    The mint path is the write path for a QA approval, so it should not pay a
    compile inside an approval write. ``cargo run`` blocks on the target-dir
    lock held by a concurrent feature-task build and does a full build on a
    cold cache, which is why the prebuilt binary is preferred when present.
    """
    manifest = feature_task_manifest()
    binary = manifest.parent / "target" / "release" / "feature-task"
    return binary if binary.exists() else None


# A prebuilt binary only does network calls, so it is bounded tightly. The
# `cargo run` fallback may need to compile first, so it gets a longer budget —
# but never an unbounded one: an unbounded subprocess on the approval write
# path hangs the approval with no surfaced error, because `capture_output`
# buffers rather than streams.
MINT_TIMEOUT_SECONDS = 120
MINT_BUILD_TIMEOUT_SECONDS = 600

# Mirrors `MAX_NOTE_LENGTH` in
# services/tasks-api/src/routes/taskAttentionOwners.ts (the single source of
# truth — the API owns this contract, this client only mirrors it). Python
# cannot import a TypeScript const, so the value is duplicated here with
# test_drift_with_server_note_cap failing if the two ever disagree. The server
# rejects on `> MAX_NOTE_LENGTH` after trimming, so exactly this many units is
# still valid.
MAX_ATTENTION_OWNER_NOTE_LENGTH = 500


def _utf16_len(value: str) -> int:
    """Length in UTF-16 code units, matching JS ``String.length``.

    The server measures ``trimmed.length``, which counts UTF-16 code units.
    Python's ``len()`` counts Unicode scalar values: the two agree for every
    BMP character and diverge on every astral one (emoji), which this repo uses
    heavily in task titles — so a plain ``len()`` guard would pass locally and
    still 400 on the wire. ``surrogatepass`` keeps lone surrogates countable
    rather than raising UnicodeEncodeError, matching how JS counts them.
    """
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


def mint_qa_attestation(task_id: str, base_url: str, pr_url: str | None = None) -> dict:
    """Run ``feature-task mechanical-evidence-check`` and return its attestation.

    The subcommand exits 0 even when the check reports failures (``main()``
    returns ``Ok(())`` unconditionally), so the verdict is read from the parsed
    ``failures`` array — never from ``$?``. A caller that trusted the exit code
    would approve against a failing attestation, which is the exact incident
    task ``ad8346ee`` exists to close.
    """
    manifest = feature_task_manifest()
    if not manifest.exists():
        raise SystemExit(f"feature-task crate not found at {manifest}")

    binary = feature_task_binary()
    if binary is not None:
        cmd = [str(binary)]
        timeout = MINT_TIMEOUT_SECONDS
    else:
        cmd = ["cargo", "run", "--quiet", "--release", "--manifest-path", str(manifest), "--"]
        timeout = MINT_BUILD_TIMEOUT_SECONDS

    cmd += [
        "mechanical-evidence-check",
        "--base-url",
        base_url,
        "--task-id",
        task_id,
    ]
    if pr_url:
        cmd += ["--pr-url", pr_url]

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
        )
    except FileNotFoundError as exc:  # cargo not on PATH
        raise SystemExit(f"cargo is required to mint a qa_agent attestation: {exc}")
    except subprocess.TimeoutExpired as exc:
        # Named retry step, so the operator does not have to guess. A timeout
        # here is a build-lock or cold-cache problem, not an evidence problem,
        # so it must not be mistaken for a failing AC-evidence check.
        raise SystemExit(
            f"mechanical-evidence-check did not finish within {timeout}s while minting "
            f"the qa_agent attestation for task {task_id}.\n"
            "This is usually a concurrent feature-task build holding the cargo "
            "target-directory lock, or a cold build cache — not an evidence "
            "failure.\n"
            f"Retry step: build the binary once with `cargo build --release --manifest-path {manifest}`, "
            "then approve again."
        ) from exc

    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise SystemExit(f"mechanical-evidence-check failed: {detail}")

    try:
        attestation = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"Could not parse the attestation: {exc}\n{proc.stdout[:400]!r}")

    # Failures are surfaced verbatim so the caller can post them in a
    # `[qa-agent-blocked]` comment without a second round trip.
    failures = attestation.get("failures") or []
    if failures:
        listed = "\n".join(f"  - {entry}" for entry in failures)
        raise SystemExit(
            "The live mechanical AC-evidence check reported failures, so this PR "
            "cannot receive a qa_agent approval yet:\n"
            f"{listed}\n"
            "Fix the evidence on the PR and approve again."
        )

    return attestation


def resolve_agent_id() -> str | None:
    """Resolve the current OpenClaw agent without guessing from credentials.

    Heartbeat processes expose ``OPENCLAW_AGENT_ID``.  ``AGENT_ID`` is kept as
    a legacy fallback, and Codex sessions can identify the agent from their
    per-agent ``CODEX_HOME`` path.  The allow-list prevents an arbitrary
    environment value from selecting an unrelated credential variable.
    """
    for value in (os.getenv("OPENCLAW_AGENT_ID"), os.getenv("AGENT_ID")):
        agent = (value or "").strip().lower()
        if agent in _SUPPORTED_AGENT_IDS:
            return agent

    codex_home = os.getenv("CODEX_HOME", "")
    marker = "/.openclaw/agents/"
    if marker in codex_home and codex_home.endswith("/agent/codex-home"):
        agent = codex_home.split(marker, 1)[1].split("/", 1)[0].strip().lower()
        if agent in _SUPPORTED_AGENT_IDS:
            return agent
    return None


def resolve_default_token() -> str:
    """Return the current agent's Tasks API token, without impersonation.

    Per-agent credentials take precedence when the runtime identifies an
    agent.  The generic token remains a compatibility fallback for callers
    such as isolated service workers that intentionally provide only
    ``TASKS_API_APPROVAL_TOKEN``.
    """
    agent = resolve_agent_id()
    if agent:
        scoped = (os.getenv(f"{agent.upper()}_TASKS_API_APPROVAL_TOKEN") or "").strip()
        if scoped:
            return scoped
    return (os.getenv("TASKS_API_APPROVAL_TOKEN") or "").strip()


def api_request(method: str, base_url: str, path: str, payload=None, *, token: str | None = None):
    url = f"{base_url.rstrip('/')}{path}"
    data = None
    headers = {"content-type": "application/json"}
    # Per-call `token` overrides automatic agent-scoped resolution. This lets
    # trusted service processes authenticate with a specific credential while
    # heartbeat/CLI callers use their own `<AGENT>_TASKS_API_APPROVAL_TOKEN`.
    # The generic TASKS_API_APPROVAL_TOKEN remains the fallback for callers
    # without an identifiable agent.
    resolved_token = (token if token is not None else resolve_default_token()).strip()
    if resolved_token:
        headers["authorization"] = f"Bearer {resolved_token}"
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        # The OpenClaw secret-egress proxy (HTTP_PROXY/HTTPS_PROXY) exists to
        # substitute protected secret sentinels into requests bound for
        # approved *external* destinations. TASKS_API_BASE_URL is always a
        # local service call and never carries a secret sentinel, but
        # `urllib.request`'s default opener honours the ambient proxy env
        # vars unconditionally (NO_PROXY is not set in most agent shells).
        # That silently routed every Tasks API call through the egress
        # proxy, which correctly refuses non-allowlisted destinations with
        # an HTTP 502 ("Secret egress proxy refused the request."). This
        # looked like an intermittent Tasks API outage (urllib 502 vs. a
        # direct `curl` 200) for multiple agents' heartbeats on 2026-10-10.
        # Use a proxy-free opener so Tasks API calls never traverse that
        # proxy, regardless of the caller's environment.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=30) as resp:
            body = resp.read().decode("utf-8")
            return json.loads(body) if body else {}
    except Exception as e:  # noqa: BLE001
        print(f"API {method} {path} failed: {e}", file=sys.stderr)
        raise


def service_token_env(name: str) -> str | None:
    """Read a per-agent service-token env var; return None if unset/empty.

    Use this to fetch a per-agent credential for the tasks-api mutation
    surface. Pass the returned value to `api_request(..., token=...)` so
    the API derives the comment author / audit-trail actor correctly
    (task 0719a8e3). Falls back to TASKS_API_APPROVAL_TOKEN when the
    per-agent env var is unset, mirroring the prior single-token flow.
    """
    value = (os.getenv(name) or "").strip()
    return value or None


def get_base_url() -> str:
    base = (os.getenv("TASKS_API_BASE_URL") or "").strip()
    if not base:
        raise SystemExit("TASKS_API_BASE_URL is required")
    return base


def get_task(task_id: str, base_url: str | None = None) -> dict:
    """Fetch a single task by ID. Returns task dict; unwraps API 'data'.

    A body whose ``data`` is null (or not an object) unwraps to ``{}`` rather
    than ``None``. Callers treat the result as a task dict and call ``.get``
    on it -- ``tech_design_url`` does ``task.get("comments")`` -- so a null
    payload must degrade to an empty task instead of raising
    ``AttributeError: 'NoneType' object has no attribute 'get'``. The old
    ``fetch_task_detail`` path had this same ``or {}`` guard; restoring it
    here keeps both readers equivalent.
    """
    base = base_url or get_base_url()
    resp = api_request("GET", base, f"/tasks/{task_id}")
    if isinstance(resp, dict) and "data" in resp:
        data = resp["data"]
        return data if isinstance(data, dict) else {}
    return resp if isinstance(resp, dict) else {}


def get_workflow_projection(task_id: str, base_url: str | None = None) -> dict:
    """Fetch the compact workflow projection for one task.

    Returns the projection dict; unwraps API 'data'. The projection is the
    detail route's strict subset with the comment thread replaced by the
    derived facts an automation client reads, so a client that only needs
    those facts does not have to pull the thread (task f597a4a3).
    """
    base = base_url or get_base_url()
    resp = api_request("GET", base, f"/tasks/{task_id}/workflow-projection")
    if isinstance(resp, dict) and "data" in resp:
        data = resp["data"]
        return data if isinstance(data, dict) else {}
    return resp if isinstance(resp, dict) else {}


def list_tasks(
    limit: int = 20,
    status: str | list[str] | None = None,
    assignee: str | None = None,
    blocked: bool | None = None,
    ready: bool | None = None,
    priority: str | None = None,
    q: str | None = None,
    workflow_gate_owner: str | None = None,
    attention_owner: str | None = None,
    base_url: str | None = None,
    **extra_params,
) -> list:
    """List tasks with optional filters. Returns list of task dicts."""
    base = base_url or get_base_url()
    # If multiple statuses requested, fan out one call per status and merge.
    if isinstance(status, list):
        results = []
        for s in status:
            results.extend(list_tasks(limit=limit, status=s, assignee=assignee,
                                       blocked=blocked, ready=ready, priority=priority,
                                       q=q, workflow_gate_owner=workflow_gate_owner,
                                       attention_owner=attention_owner,
                                       base_url=base_url, **extra_params))
        return results
    params = {"limit": str(limit)}
    if status is not None:
        params["status"] = status
    if assignee is not None:
        params["assignee"] = assignee
    if blocked is not None:
        params["blocked"] = "true" if blocked else "false"
    if ready is not None:
        params["ready"] = "true" if ready else "false"
    if priority is not None:
        params["priority"] = priority
    if q is not None:
        params["q"] = q
    if workflow_gate_owner is not None:
        # Discovery filter for outstanding explicit workflow gates whose
        # configured owner matches. Empty/whitespace values are dropped so a
        # stray --workflow-gate-owner "" from a UI flow doesn't surface as a
        # zero-result filter call.
        wgo = workflow_gate_owner.strip()
        if wgo:
            params["workflowGateOwner"] = wgo
    if attention_owner is not None:
        ao = attention_owner.strip()
        if ao:
            params["attentionOwner"] = ao
    params.update(extra_params)
    path = "/tasks?" + urllib.parse.urlencode(params)
    resp = api_request("GET", base, path)
    if isinstance(resp, dict) and "data" in resp:
        return resp["data"] if isinstance(resp["data"], list) else []
    return []


def remove_self_from_attention_owners(
    task_id: str, name: str, *, base_url: str | None = None, token: str | None = None
) -> dict:
    """Advance the stack by removing ``name`` only when it is the top slot.

    Later slots, including repeated occurrences of ``name``, are preserved
    exactly. If another owner is currently on top this is a no-op: a dormant
    escalation target must not mutate routing state.
    """
    base = base_url or get_base_url()
    task = get_task(task_id, base_url=base)
    current = list(task.get("attentionOwners") or [])
    if not current or str(current[0]).strip().casefold() != name.strip().casefold():
        return task
    resp = api_request(
        "PATCH", base, f"/tasks/{task_id}", {"attentionOwners": current[1:]}, token=token
    )
    if isinstance(resp, dict) and "data" in resp:
        return resp["data"]
    return resp if isinstance(resp, dict) else task


def add_self_to_attention_owners(
    task_id: str,
    name: str,
    note: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
) -> dict:
    """Add ``name`` as a new attention-owner row with the required reason.

    The new write contract (task ``91864257`` AC2) requires a non-empty
    ``note``; without it the request 400s. Use ``resolve_own_attention_owner``
    to drop only the current top slot.

    The helper uses the per-row ``POST /tasks/:id/attention-owners``
    endpoint so the note is recorded against the new row rather than as a
    full-stack PATCH side-effect.
    """
    if not isinstance(note, str) or not note.strip():
        raise ValueError("note is required (non-empty after trim)")
    base = base_url or get_base_url()
    resp = api_request(
        "POST",
        base,
        f"/tasks/{task_id}/attention-owners",
        {"owner": name, "note": note.strip()},
        token=token,
    )
    if isinstance(resp, dict) and "data" in resp:
        return resp["data"]
    return resp if isinstance(resp, dict) else {}


def resolve_own_attention_owner(
    task_id: str,
    name: str,
    *,
    note: str | None = None,
    base_url: str | None = None,
    token: str | None = None,
) -> dict:
    """Drop only the current top-of-stack row when ``name`` matches.

    Mirrors the AC5 contract: removes exactly the current top row,
    preserves every later row, and the call is server-validated against
    the authenticated actor (Tom/Quinn can override). Returns the
    post-resolve mapper payload so callers can read ``nextTopOwner``.
    """
    base = base_url or get_base_url()
    payload = {"note": note} if note else {}
    resp = api_request(
        "POST",
        base,
        f"/tasks/{task_id}/attention-owners/self-resolve",
        payload,
        token=token,
    )
    if isinstance(resp, dict) and "data" in resp:
        return resp["data"]
    return resp if isinstance(resp, dict) else {}


def reconcile_attention_owners(
    task_id: str,
    attention_owners: list[str],
    note: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
) -> dict:
    """Replace the full attention-owner stack via the reason-bearing endpoint.

    This is the supported path for cross-agent attention-owner writes
    (task ``91864257`` AC2 / AC5). Use it whenever the caller needs to
    add, remove, or reorder attention owners — the API records the
    authenticated actor on every row, preserving audit metadata. A blank
    ``note`` raises locally and the server returns 400 on the wire if a
    caller bypasses the helper.

    A ``note`` over ``MAX_ATTENTION_OWNER_NOTE_LENGTH`` also raises locally,
    measured in UTF-16 code units over the trimmed string so the check matches
    the server's ``normalizeNoteString`` exactly. It raises rather than
    truncates: these notes are agent-authored routing text, and silently
    clipping one drops the clause a human was meant to read while the call
    still reports success.

    The ``/tasks/:id/attention-owners/reconcile`` route is POST-only; an
    OPTIONS or GET probe returns 404, which is normal — do not treat
    that as a deployment or credential issue. Use this helper or call
    POST directly with an authenticated credential.
    """
    if not isinstance(note, str) or not note.strip():
        raise ValueError("note is required (non-empty after trim)")
    # Measure exactly what gets serialized: the server trims, then measures.
    trimmed = note.strip()
    note_length = _utf16_len(trimmed)
    if note_length > MAX_ATTENTION_OWNER_NOTE_LENGTH:
        raise ValueError(
            f"note is {note_length} UTF-16 code units after trim; the Tasks API "
            f"rejects notes longer than {MAX_ATTENTION_OWNER_NOTE_LENGTH} with "
            "400 INVALID_ATTENTION_OWNER_NOTE (MAX_NOTE_LENGTH in "
            "services/tasks-api/src/routes/taskAttentionOwners.ts). Shorten the "
            "note rather than relying on truncation."
        )
    base = base_url or get_base_url()
    resp = api_request(
        "POST",
        base,
        f"/tasks/{task_id}/attention-owners/reconcile",
        {
            "attentionOwners": list(attention_owners),
            "note": trimmed,
        },
        token=token,
    )
    if isinstance(resp, dict) and "data" in resp:
        return resp["data"]
    return resp if isinstance(resp, dict) else {}


def _blocking_comment(task: dict) -> str | None:
    """Return the text of the latest [feature-task-progress-checklist] comment, if any."""
    for comment in reversed(task.get("comments") or []):
        text = comment.get("text") or comment.get("body") or ""
        if "[feature-task-progress-checklist]" in text:
            # Return just the failure lines, not the tag itself
            lines = [l for l in text.splitlines() if l.strip() and "[feature-task-progress-checklist]" not in l]
            return " | ".join(lines[:3]) if lines else None
    return None


def _fetch_tasks_multi_status(statuses: list[str], base: str, limit: int, extra_q: dict) -> list:
    """Fetch tasks across multiple statuses, one API call per status."""
    seen: set[str] = set()
    result = []
    for status in statuses:
        q = {"limit": str(limit), "status": status, **extra_q}
        path = "/tasks?" + urllib.parse.urlencode(q)
        resp = api_request("GET", base, path)
        for task in (resp.get("data") if isinstance(resp, dict) else []) or []:
            tid = task.get("id", "")
            if tid and tid not in seen:
                seen.add(tid)
                result.append(task)
    return result


def cmd_list(args):
    base = get_base_url()
    # Heartbeat view: all Acceptance, Doing, Ready, plus 10 from Open
    if getattr(args, "heartbeat", False):
        tasks = []
        for status in ["acceptance", "doing", "ready"]:
            tasks.extend(list_tasks(limit=args.limit, status=status, base_url=base))
        tasks.extend(list_tasks(limit=10, status="open", base_url=base))
        print(json.dumps({"data": tasks}, indent=2))
        return

    extra_q: dict = {}
    if args.priority:
        extra_q["priority"] = args.priority
    if args.q:
        extra_q["q"] = args.q
    if getattr(args, "assignee", None):
        extra_q["assignee"] = args.assignee
    if getattr(args, "blocked", None):
        extra_q["blocked"] = args.blocked
    if getattr(args, "ready", None):
        extra_q["ready"] = args.ready

    statuses: list[str] = args.status or []

    if getattr(args, "workflow_gate_owner", None):
        extra_q["workflowGateOwner"] = args.workflow_gate_owner
    if getattr(args, "attention_owner", None):
        extra_q["attentionOwner"] = args.attention_owner

    if len(statuses) > 1:
        # Multi-status: group output by status, include blocking comment per task
        groups: dict[str, list] = {}
        for status in statuses:
            q = {"limit": str(args.limit), "status": status, **extra_q}
            path = "/tasks?" + urllib.parse.urlencode(q)
            resp = api_request("GET", base, path)
            groups[status] = (resp.get("data") if isinstance(resp, dict) else []) or []

        if getattr(args, "summary", False):
            for status, tasks in groups.items():
                if not tasks:
                    continue
                print(f"\n=== {status.upper()} ({len(tasks)}) ===")
                for t in tasks:
                    # Fetch full task to get comments (list endpoint omits them)
                    full = get_task(t["id"], base_url=base)
                    blocker = _blocking_comment(full)
                    blocker_str = f"\n    ⛔ {blocker}" if blocker else ""
                    print(f"  [{t.get('id','')[:8]}] {t.get('title','')}{blocker_str}")
        else:
            all_tasks = [t for tasks in groups.values() for t in tasks]
            print(json.dumps({"data": all_tasks}, indent=2))
    elif statuses:
        q = {"limit": str(args.limit), "status": statuses[0], **extra_q}
        path = "/tasks?" + urllib.parse.urlencode(q)
        print(json.dumps(api_request("GET", base, path), indent=2))
    else:
        q = {"limit": str(args.limit), **extra_q}
        path = "/tasks?" + urllib.parse.urlencode(q)
        print(json.dumps(api_request("GET", base, path), indent=2))


def cmd_create(args):
    base = get_base_url()
    payload = {
        "title": args.title,
        "priority": args.priority,
        "status": args.status,
    }
    if getattr(args, "assignee", None):
        payload["assignee"] = args.assignee
    description = args.description or ""
    spec_path = getattr(args, "spec", None)
    workstreams_path = getattr(args, "workstreams", None)

    # If --spec is provided and the description doesn't already have one,
    # prepend the standard '**Spec:** <path>' line so the lobster's
    # ready_checks stage can parse it.
    if spec_path and "**Spec:**" not in description:
        description = f"**Spec:** {spec_path}\n\n{description}"

    # If --workstreams is provided, append the YAML contents as a Workstreams
    # section. Skipped if the description already has one so the caller's
    # explicit content wins.
    if workstreams_path:
        ws_text = pathlib.Path(workstreams_path).read_text().rstrip()
        if "**Workstreams**" not in description:
            if description and not description.endswith("\n\n"):
                description = description.rstrip() + "\n\n"
            description = f"{description}**Workstreams**\n\n{ws_text}\n"

    # Non-fatal warning when the final description has no Spec line. The
    # lobster hard-blocks ready_checks for feature tasks without one, but
    # we don't want to break bug/chore task creation here.
    if "**Spec:**" not in description:
        sys.stderr.write(
            "warning: task description has no '**Spec:**' line; lobster will "
            "block ready_checks for feature tasks until you add one (use "
            "--spec to set it automatically).\n"
        )

    if description:
        payload["description"] = description
    if args.tags:
        payload["tags"] = args.tags
    if getattr(args, "type", None) is not None:
        payload["taskType"] = args.type
    print(json.dumps(api_request("POST", base, "/tasks", payload), indent=2))


def cmd_patch(args):
    base = get_base_url()
    payload = {}
    if args.depends_on is not None and args.clear_dependencies:
        raise SystemExit("--depends-on and --clear-dependencies are mutually exclusive")

    # Support --field as a shortcut for picking field + value in one go
    # This enables telegram button flows like: /tasks patch --id <id> --field status
    if args.field:
        field = args.field
        value = getattr(args, field, None)
        if value is None:
            raise SystemExit(f"--field {field} requires --{field} value")
        if field in ["blocked", "ready"]:
            payload[field] = value == "true"
        else:
            payload[field] = value
    else:
        # Original behavior: explicit field flags
        for key in ["title", "priority", "status", "assignee"]:
            value = getattr(args, key)
            if value is not None:
                payload[key] = value

        # Handle blocked/ready: convert string "true"/"false" to boolean
        for key in ["blocked", "ready"]:
            value = getattr(args, key)
            if value is not None:
                payload[key] = value == "true"
    if args.tags is not None:
        payload["tags"] = args.tags
    if args.depends_on is not None:
        payload["dependsOnIds"] = args.depends_on
    if args.clear_dependencies:
        payload["dependsOnIds"] = []

    # Handle description: replace, not concatenate. The Tasks API supports
    # partial-PATCH and stores whatever description string it receives;
    # previously this branch concatenated the new value onto the existing one,
    # which caused repeated patches to multiply the description content.
    if args.description is not None:
        payload["description"] = args.description

    # Attention-owner replacement (full-replacement semantics on the API side).
    # `--attention-owners` accepts one or more names; `--clear-attention-owners`
    # replaces with `[]` to clear all rows. The two flags are mutually
    # exclusive — setting both in one call would be ambiguous.
    ao_set = bool(getattr(args, "attention_owners", None))
    ao_clear = bool(getattr(args, "clear_attention_owners", False))
    if ao_set and ao_clear:
        raise SystemExit(
            "--attention-owners and --clear-attention-owners are mutually exclusive"
        )
    if ao_clear:
        payload["attentionOwners"] = []
    elif ao_set:
        payload["attentionOwners"] = list(args.attention_owners)

    print(json.dumps(api_request("PATCH", base, f"/tasks/{args.id}", payload), indent=2))


def cmd_approve(args):
    base = get_base_url()
    payload = {"type": args.type}
    if args.note is not None:
        payload["note"] = args.note

    # `qa_agent` is the one approval type the Tasks API gates: it refuses any
    # grant that does not carry a live attestation minted against the current
    # PR head (task ad8346ee, AC1). Minting it here — in the only client that
    # writes approvals — is what makes compute -> mint -> write ship
    # atomically, rather than landing enforcement ahead of its producer and
    # 409-ing every QA approval on merge.
    if args.type == "qa_agent":
        payload["attestation"] = mint_qa_attestation(args.id, base, getattr(args, "pr_url", None))

    print(json.dumps(api_request("POST", base, f"/tasks/{args.id}/approvals", payload), indent=2))


def cmd_revoke_approval(args):
    base = get_base_url()
    print(json.dumps(api_request("DELETE", base, f"/tasks/{args.id}/approvals/{args.type}"), indent=2))


def cmd_archive(args):
    base = get_base_url()
    print(json.dumps(api_request("DELETE", base, f"/tasks/{args.id}"), indent=2))


def cmd_get(args):
    base = get_base_url()
    task = get_task(args.id, base_url=base)
    print(json.dumps(task, indent=2))


def build_parser():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    g = sub.add_parser("get", help="Fetch one task with full details including comments")
    g.add_argument("--id", required=True, dest="id", help="Full task UUID")
    g.set_defaults(func=cmd_get)

    l = sub.add_parser("list", help="List tasks with optional filters")
    l.add_argument("--limit", type=int, default=20, help="Max results per status (default 20)")
    l.add_argument("--status", action="append", default=[], metavar="STATUS",
                   help="Filter by status; repeat for multiple: --status doing --status ready")
    l.add_argument("--priority", help="Filter by priority: urgent|high|medium|low")
    l.add_argument("--q", help="Free-text search against title/description, or a full task UUID")
    l.add_argument("--assignee", help="Filter by assignee name e.g. Rowan")
    l.add_argument("--blocked", choices=["true", "false"], help="Filter by blocked flag")
    l.add_argument("--ready", choices=["true", "false"], help="Filter by ready flag")
    l.add_argument("--workflow-gate-owner", dest="workflow_gate_owner",
                   help="Filter to tasks with an outstanding workflow gate owned by this person (e.g. Quinn for tech_design)")
    l.add_argument("--attention-owner", dest="attention_owner",
                   help="Filter to tasks with at least one attention-owner row for this person (exceptional / unmodelled blockers)")
    l.add_argument("--heartbeat", action="store_true",
                   help="All acceptance/doing/ready tasks + 10 open — useful for agent heartbeat passes")
    l.add_argument("--summary", action="store_true",
                   help="Human-readable grouped output per status with latest blocking comment inline")
    l.set_defaults(func=cmd_list)

    c = sub.add_parser("create", help="Create a new task")
    c.add_argument("--title", required=True, help="Task title")
    c.add_argument("--description", help="Task body (plain text or markdown)")
    c.add_argument("--spec", help="Spec file path — prepended as '**Spec:** <path>' if not already in description")
    c.add_argument("--workstreams", help="YAML file path — appended as **Workstreams** section if missing")
    c.add_argument("--status", default="open", help="Initial status (default: open)")
    c.add_argument("--priority", default="medium", help="Priority: urgent|high|medium|low (default: medium)")
    c.add_argument("--tags", nargs="*", help="Tags to apply")
    c.add_argument("--type", help="Task type: feature|content|code|research. See agents/skills/ops/tasks-create/SKILL.md for selection rules.")
    c.add_argument("--assignee", help="Assignee name e.g. Rowan")
    c.set_defaults(func=cmd_create)

    u = sub.add_parser("patch", help="Update fields on an existing task")
    u.add_argument("--id", required=True, help="Full task UUID")
    u.add_argument("--field", choices=["status", "priority", "blocked", "ready", "assignee", "title", "description", "tags"],
                   help="Single-field shortcut; pair with the matching value flag")
    u.add_argument("--title", help="New title")
    u.add_argument("--description", help="Replace full description (not appended)")
    u.add_argument("--status", help="New status: open|ready|doing|acceptance|done")
    u.add_argument("--priority", help="New priority: urgent|high|medium|low")
    u.add_argument("--assignee", help="New assignee")
    u.add_argument("--tags", nargs="*", help="Replace tags")
    u.add_argument("--depends-on", nargs="+", dest="depends_on", help="Replace dependencies with these task IDs")
    u.add_argument("--clear-dependencies", action="store_true", help="Remove all dependencies")
    u.add_argument("--blocked", choices=["true", "false"], help="Set blocked flag")
    u.add_argument("--ready", choices=["true", "false"], help="Set ready flag")
    u.add_argument("--attention-owners", dest="attention_owners", nargs="+", default=None,
                   help="Replace the full attention-owner set with the given names (repeatable); cannot be combined with --clear-attention-owners")
    u.add_argument("--clear-attention-owners", dest="clear_attention_owners", action="store_true",
                   help="Clear all attention-owner rows; does NOT touch task.blocked, dependencies, or approvals")
    u.set_defaults(func=cmd_patch)

    approve = sub.add_parser("approve", help="Grant a structured task approval as the authenticated service actor")
    approve.add_argument("--id", required=True, help="Full task UUID")
    approve.add_argument("--type", required=True, choices=["spec", "tech_design", "qa_agent", "accepted"])
    approve.add_argument("--note", help="Optional approval rationale")
    approve.add_argument(
        "--pr-url",
        help=(
            "qa_agent only: PR URL to attest. Omit to derive it from the task's most "
            "recent [implementer-prs] comment (the same rule the delivery gate uses). "
            "Pass it explicitly only when that set is ambiguous."
        ),
    )
    approve.set_defaults(func=cmd_approve)

    revoke = sub.add_parser("revoke-approval", help="Revoke a structured task approval as the authenticated service actor")
    revoke.add_argument("--id", required=True, help="Full task UUID")
    revoke.add_argument("--type", required=True, choices=["spec", "tech_design", "qa_agent", "accepted"])
    revoke.set_defaults(func=cmd_revoke_approval)

    a = sub.add_parser("archive", help="Archive (soft-delete) a task")
    a.add_argument("--id", required=True, help="Full task UUID")
    a.set_defaults(func=cmd_archive)

    return p


def main():
    parser = build_parser()
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
