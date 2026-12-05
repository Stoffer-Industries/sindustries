"""Shared Tasks API credential resolution.

The Tasks API is Clerk-gated: **every** endpoint, including ``GET /tasks``,
answers an unauthenticated request with ``401 AUTH_REQUIRED``. A caller that
forgets the ``Authorization: Bearer <token>`` header does not get an empty
result set or a helpful error - it gets a 401 that looks like an outage.

Several scripts used to carry their own ``urllib`` implementation instead of
the maintained client (``agents/skills/ops/tasks-api/tasks_api_client.py``)
and sent no ``Authorization`` header at all:

  * ``agents/workflows/feature-task/run.py`` - the feature-task Lobster's
    ``discover_tasks()``. This one blocked the whole feature/code task sweep:
    the Lobster could not list a single task, so it could not progress any.
  * ``agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py``
  * ``agents/skills/ops/tasks-analytics/scripts/_common.py``

The duplicate implementations each fixed the *proxy* problem (urllib honours
ambient ``HTTP_PROXY``/``HTTPS_PROXY`` and the secret-egress proxy refuses
local destinations with a 502) but none of them ever carried the credential.
This module is the single resolution order those callers now share, so the
next contract change cannot be missed by one copy and not the others.

Resolution order
----------------
1. ``<AGENT>_TASKS_API_APPROVAL_TOKEN`` - per-agent credential, when the
   caller knows which agent it is acting as.
2. ``TASKS_API_APPROVAL_TOKEN`` - the generic credential. It authenticates as
   Quinn; use it only for workflow reads that are not agent-scoped.
3. Any extra keys the caller names (for example
   ``QUINN_TASKS_API_APPROVAL_TOKEN`` for Quinn's own pipeline).
4. The same names read from ``~/.openclaw/.env``, because cron and isolated
   service processes do not always inherit the runtime environment.

Environment variables win over the dotenv file so a caller can override a
credential for a single run without editing shared state.
"""

from __future__ import annotations

import os
from pathlib import Path

DOTENV_PATH = Path.home() / ".openclaw" / ".env"

#: Generic credential. Authenticates as Quinn - see the module docstring.
GENERIC_TOKEN_ENV_KEY = "TASKS_API_APPROVAL_TOKEN"


def _dotenv_value(key: str, dotenv_path: Path | None = None) -> str:
    """Return the value for ``key`` in the OpenClaw dotenv file, or ""."""
    path = dotenv_path or DOTENV_PATH
    try:
        lines = path.read_text().splitlines()
    except Exception:
        return ""
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, _, value = line.partition("=")
        if name.strip() != key:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        return value
    return ""


def _candidate_keys(agent_id: str | None, extra_env_keys: tuple[str, ...]) -> list[str]:
    keys: list[str] = []
    if agent_id:
        scoped = f"{agent_id.strip().upper()}_TASKS_API_APPROVAL_TOKEN"
        if scoped not in keys:
            keys.append(scoped)
    if GENERIC_TOKEN_ENV_KEY not in keys:
        keys.append(GENERIC_TOKEN_ENV_KEY)
    for key in extra_env_keys:
        if key and key not in keys:
            keys.append(key)
    return keys


def resolve_tasks_api_token(
    agent_id: str | None = None,
    extra_env_keys: tuple[str, ...] = (),
    dotenv_path: Path | None = None,
) -> str:
    """Return the Tasks API bearer token, or "" when none is configured.

    ``agent_id`` selects the per-agent credential first. ``extra_env_keys`` adds
    caller-specific fallbacks (for example Quinn's pipeline token).
    """
    keys = _candidate_keys(agent_id, extra_env_keys)
    for key in keys:
        value = (os.environ.get(key) or "").strip()
        if value:
            return value
    for key in keys:
        value = _dotenv_value(key, dotenv_path).strip()
        if value:
            return value
    return ""


def auth_headers(
    agent_id: str | None = None,
    extra_env_keys: tuple[str, ...] = (),
    dotenv_path: Path | None = None,
) -> dict[str, str]:
    """Return request headers carrying the Tasks API bearer token.

    The header is omitted entirely when no credential is configured, so a
    caller can detect the misconfiguration instead of sending an empty
    ``Bearer`` value (which the API rejects with a 401 just the same).
    """
    headers = {"content-type": "application/json"}
    token = resolve_tasks_api_token(agent_id, extra_env_keys, dotenv_path)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers
