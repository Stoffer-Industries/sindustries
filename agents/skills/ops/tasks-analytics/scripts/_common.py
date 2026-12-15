"""Shared helpers for the tasks-analytics scripts.

Not a public entry point — imported by the sibling scripts in this
directory. Keeps the `TASKS_API_BASE_URL` convention consistent with
`agents/skills/ops/tasks-api/tasks_api_client.py`.
"""

from __future__ import annotations

import datetime
import importlib.util
import json
import os
import pathlib
import sys
import urllib.request

# Bootstrap `agents.lib` so `from agents.lib.tasks_api_auth import ...` works
# under plain `python3 <this>.py` invocations, mirroring the pattern used by
# agents/workflows/feature-task/run.py.
import sys as _sys
from pathlib import Path as _p
_w = next(
    (a for a in [_p(__file__).resolve().parent, *_p(__file__).resolve().parents]
     if (a / "agents" / "lib").is_dir()), None)
if _w is not None and str(_w) not in _sys.path:
    _sys.path.insert(0, str(_w))
del _sys, _p, _w

from agents.lib.tasks_api_auth import auth_headers

# The shared client owns the conditional-read mechanism (task a610bbf9). The
# analytics scripts reuse it for task-list reads instead of growing a second
# ETag implementation.
_CLIENT_PATH = (
    pathlib.Path(__file__).resolve().parents[4]
    / "skills"
    / "ops"
    / "tasks-api"
    / "tasks_api_client.py"
)
_client_spec = importlib.util.spec_from_file_location("tasks_api_client", _CLIENT_PATH)
tasks_api_client = importlib.util.module_from_spec(_client_spec)
assert _client_spec.loader is not None
_client_spec.loader.exec_module(tasks_api_client)


def get_base_url() -> str:
    base = (os.getenv("TASKS_API_BASE_URL") or "").strip()
    if not base:
        raise SystemExit("TASKS_API_BASE_URL is required")
    return base.rstrip("/")


def fetch_tasks(path: str, base_url: str | None = None) -> dict:
    """Conditional read of a Tasks list path.

    Routed through the shared client's conditional transport so an unchanged
    board costs a 304 instead of a full collection payload, and so there is
    exactly one conditional-read implementation to maintain (task a610bbf9).
    """
    base = base_url or get_base_url()
    _status, body, _from_cache = tasks_api_client.conditional_get_json(
        base, path, auth_headers()
    )
    return body


def fetch(path: str, base_url: str | None = None) -> dict:
    base = base_url or get_base_url()
    url = f"{base}{path}"
    try:
        # The OpenClaw secret-egress proxy (HTTP_PROXY/HTTPS_PROXY) exists to
        # substitute protected secret sentinels into requests bound for
        # approved *external* destinations. The Tasks API is a local service
        # call and never carries a secret sentinel, but urllib's default
        # opener honours the ambient proxy env vars unconditionally, so the
        # proxy refuses this non-allowlisted local destination with HTTP 502
        # ("Secret egress proxy refused the request.") — indistinguishable
        # from a real Tasks API outage. Use a proxy-free opener so Tasks API
        # calls never traverse that proxy, whatever the caller's environment.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        # The Tasks API is Clerk-gated: every endpoint answers an
        # unauthenticated request with 401 AUTH_REQUIRED. This module carried
        # its own urllib copy that fixed the proxy problem but never sent the
        # credential, so analytics reads failed with 401.
        request = urllib.request.Request(url, headers=auth_headers(), method="GET")
        with opener.open(request, timeout=30) as resp:
            body = resp.read().decode("utf-8")
            return json.loads(body) if body else {}
    except Exception as e:  # noqa: BLE001
        print(f"GET {path} failed: {e}", file=sys.stderr)
        raise


def cutoff_utc(days: int) -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days)


def parse_iso(ts: str) -> datetime.datetime:
    return datetime.datetime.fromisoformat(ts.replace("Z", "+00:00"))


def fetch_terminal_tasks(
    days: int = 7,
    statuses: tuple[str, ...] = ("done", "accepted"),
    base_url: str | None = None,
) -> list[dict]:
    """Tasks that completed within the last `days` days, across `statuses`.

    Some deployments don't support every status filter (e.g. `accepted`) —
    skip failures per-status rather than aborting the whole call.
    """
    cutoff = cutoff_utc(days).isoformat()
    out: list[dict] = []
    for status in statuses:
        try:
            data = fetch_tasks(f"/tasks?status={status}&limit=50", base_url).get("data", [])
        except Exception:  # noqa: BLE001
            continue
        for t in data:
            if t.get("completedAt", "") >= cutoff:
                out.append(t)
    return out
