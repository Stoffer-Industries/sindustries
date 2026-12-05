"""Shared Tasks API credential resolution.

The Tasks API is Clerk-gated: **every** endpoint, including ``GET /tasks``,
answers an unauthenticated request with ``401 AUTH_REQUIRED``. A caller that
forgets the ``Authorization: Bearer <token>`` header does not get an empty
result set or a helpful error - it gets a 401 that looks like an outage.

Several scripts used to carry their own ``urllib`` implementation of the client
instead of the maintained client
(``agents/skills/ops/tasks-api/tasks_api_client.py``) and sent no
``Authorization`` header at all:

  * ``agents/workflows/feature-task/run.py`` - the feature-task Lobster
    ``discover_tasks()``. This one blocked the whole feature/code task sweep:
    the Lobster could not list a single task, so it could not progress any.
  * ``agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py``
  * ``agents/skills/ops/tasks-analytics/scripts/_common.py``

This module is the single resolution order those callers now share, so the next
contract change cannot be missed by one copy and not the others.

Resolution order
----------------
1. **Caller-named service credentials** (``extra_env_keys``). These are the
   credential the operation is meant to act as - for the feature-task Lobster
   that is ``FEATURE_TASK_LOBSTER_TOKEN``, whose actor is
   ``feature_task_lobster`` and whose scope is deliberately narrow.
2. ``<AGENT>_TASKS_API_APPROVAL_TOKEN`` - the per-agent credential. The agent
   is auto-detected from the runtime (see ``resolve_agent_id``) when the caller
   does not name one, so a script running inside one agent runtime never
   silently borrows another agent identity.
3. ``TASKS_API_APPROVAL_TOKEN`` - the generic credential. It authenticates as
   Quinn; use it only for workflow reads that are not agent-scoped.

**Each key is resolved env-then-dotenv, in that order, one key at a time.**
That matters: resolving all env keys before all dotenv keys lets a generic
``TASKS_API_APPROVAL_TOKEN`` that happens to be in the environment outrank a
per-agent ``ROWAN_TASKS_API_APPROVAL_TOKEN`` that only exists in
``~/.openclaw/.env`` - the generic credential would win even though a more
specific one was configured. AGENTS.md says explicitly not to fall back to the
shared generic token, so the more specific credential has to win.

The dotenv file is consulted because cron and isolated service processes do
not always inherit the runtime environment.
"""

from __future__ import annotations

import os
from pathlib import Path

DOTENV_PATH = Path.home() / ".openclaw" / ".env"

#: Generic credential. Authenticates as Quinn - see the module docstring.
GENERIC_TOKEN_ENV_KEY = "TASKS_API_APPROVAL_TOKEN"

#: The agents that own a per-agent Tasks API credential. The allow-list stops
#: an arbitrary environment value from selecting an unrelated credential
#: variable. Keep in sync with ``_SUPPORTED_AGENT_IDS`` in
#: ``agents/skills/ops/tasks-api/tasks_api_client.py`` - the maintained client
#: has the same list and the same resolution.
_SUPPORTED_AGENT_IDS = frozenset({"quinn", "rowan", "ash", "ivy", "lox", "vara"})


def resolve_agent_id() -> str | None:
    """Resolve the current OpenClaw agent without guessing from credentials.

    Heartbeat processes expose ``OPENCLAW_AGENT_ID``. ``AGENT_ID`` is kept as
    a legacy fallback, and Codex sessions can identify the agent from their
    per-agent ``CODEX_HOME`` path. The allow-list prevents an arbitrary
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


def _strip_inline_comment(value: str) -> str:
    """Drop a trailing ``# comment`` from an unquoted dotenv value.

    A ``#`` only starts a comment when it follows whitespace, so a value that
    legitimately contains ``#`` (a password, a URL fragment) survives. A value
    inside quotes keeps everything, including a ``#``.
    """
    stripped = value.strip()
    if len(stripped) >= 2 and stripped[0] == stripped[-1] and stripped[0] in (chr(34), chr(39)):
        return stripped[1:-1]
    for index, char in enumerate(stripped):
        if char == "#" and index > 0 and stripped[index - 1] in " \t":
            return stripped[:index].strip()
    return stripped


def _dotenv_value(key: str, dotenv_path: Path | None = None) -> str:
    """Return the value for ``key`` in the OpenClaw dotenv file, or ""."""
    path = dotenv_path or DOTENV_PATH
    try:
        lines = path.read_text().splitlines()
    except Exception:
        return ""
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export "):].lstrip()
        if "=" not in line:
            continue
        name, _, value = line.partition("=")
        if name.strip() != key:
            continue
        return _strip_inline_comment(value)
    return ""


def _candidate_keys(agent_id: str | None, extra_env_keys: tuple[str, ...]) -> list[str]:
    """Build the credential keys in priority order.

    Caller-named service credentials come first: they are the credential the
    operation is supposed to act as. Then the per-agent credential, then the
    generic fallback.
    """
    keys: list[str] = []
    for key in extra_env_keys:
        if key and key not in keys:
            keys.append(key)
    resolved_agent = agent_id or resolve_agent_id()
    if resolved_agent:
        scoped = f"{resolved_agent.strip().upper()}_TASKS_API_APPROVAL_TOKEN"
        if scoped not in keys:
            keys.append(scoped)
    if GENERIC_TOKEN_ENV_KEY not in keys:
        keys.append(GENERIC_TOKEN_ENV_KEY)
    return keys


def resolve_tasks_api_token(
    agent_id: str | None = None,
    extra_env_keys: tuple[str, ...] = (),
    dotenv_path: Path | None = None,
) -> str:
    """Return the Tasks API bearer token, or "" when none is configured.

    ``agent_id`` selects the per-agent credential; when it is omitted the
    running agent is detected from the runtime environment. ``extra_env_keys``
    names service credentials that take priority - for example
    ``FEATURE_TASK_LOBSTER_TOKEN`` for the feature-task Lobster own calls.
    """
    for key in _candidate_keys(agent_id, extra_env_keys):
        value = (os.environ.get(key) or "").strip()
        if value:
            return value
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
