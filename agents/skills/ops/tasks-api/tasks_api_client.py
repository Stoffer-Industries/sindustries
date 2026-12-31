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
import contextlib
import fcntl
import hashlib
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

# Bootstrap `agents.lib` so the shared Tasks API base-URL validator is
# importable under a plain `python3 <this>.py` invocation. Walks up from
# `__file__` looking for a directory containing `agents/lib/`.
import sys as _sys
from pathlib import Path as _p
_w = next(
    (a for a in [_p(__file__).resolve().parent, *_p(__file__).resolve().parents]
     if (a / "agents" / "lib").is_dir()), None)
if _w is not None and str(_w) not in _sys.path:
    _sys.path.insert(0, str(_w))
del _sys, _p, _w

from agents.lib.tasks_api_base_url import validate_base_url

# The feature-task binary freshness rule has exactly ONE implementation,
# shared with the eval grader (agents/evals/graders.py), so the two cannot
# answer "is this binary current?" differently (PR #1307 review). Aliased on
# import so this module's own `feature_task_manifest`/`feature_task_binary`
# keep their existing names and docstrings for every existing caller.
from agents.lib.feature_task_binary import (
    feature_task_binary as _shared_feature_task_binary,
    feature_task_manifest as _shared_feature_task_manifest,
)


_SUPPORTED_AGENT_IDS = frozenset({"quinn", "rowan", "ash", "ivy", "lox", "vara"})


def feature_task_manifest() -> pathlib.Path:
    """Path to the Rust ``feature-task`` crate that owns the evidence check.

    The mechanical AC-evidence check has exactly ONE implementation — the Rust
    ``ac_parsing::mechanical_evidence_failures``. This client does not
    reimplement it in Python; it invokes the real thing and forwards the
    attestation it prints (design decision D1, task ad8346ee).
    """
    return _shared_feature_task_manifest()


def feature_task_binary() -> pathlib.Path | None:
    """Path to a prebuilt ``feature-task`` release binary, if one exists AND is current.

    The mint path is the write path for a QA approval, so it should not pay a
    compile inside an approval write. ``cargo run`` blocks on the target-dir
    lock held by a concurrent feature-task build and does a full build on a
    cold cache, which is why the prebuilt binary is preferred when present.

    BUT the preference is only safe while the binary is NEWER than the source
    it was built from. Nothing in the fleet refreshes the release profile: the
    Lobster builds the DEV profile on every run, and ``target/`` is gitignored,
    so the release binary survives the Edge webhook's rewrite of the canonical
    checkout and ages indefinitely. Measured 2026-12-23: the prebuilt binary
    was dated 2026-12-18 while the crate's newest source commit was
    2026-12-23T01:59:09Z, so the QA attestation path could attest against
    stale logic — silently, because a stale binary still returns a
    structurally valid attestation.

    So the binary is used only when it is at least as new as the newest source
    file. The freshness rule itself lives in the shared
    ``agents/lib/feature_task_binary`` module, which this client and the eval
    grader (``agents/evals/graders.py``) both call — a second implementation
    here is exactly the drift that module exists to prevent (PR #1307
    review). A stale binary falls back to ``cargo run --release``, which
    rebuilds it: a slow build inside an approval write is the correct
    outcome, and a wrong verdict is not.
    """

    def _report_stale(binary: pathlib.Path, binary_mtime: float, source_mtime: float) -> None:
        binary_iso = datetime.fromtimestamp(binary_mtime, tz=timezone.utc).isoformat()
        source_iso = datetime.fromtimestamp(source_mtime, tz=timezone.utc).isoformat()
        print(
            "note: the prebuilt feature-task binary is stale "
            f"(binary mtime {binary_iso} < newest source mtime {source_iso}); "
            "rebuilding it rather than trusting it.",
            file=sys.stderr,
        )

    return _shared_feature_task_binary(
        feature_task_manifest().parent,
        on_stale=_report_stale,
    )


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
    # Fail closed on a base URL that is not a usable URL, BEFORE any request is
    # attempted. `get_base_url()` validates the env-derived value, but a caller
    # that passes an explicit base_url reaches this function without that
    # check - and on 2026-12-18 that explicit path is exactly how an
    # UNEXPANDED PLACEHOLDER ("${tasks_api_base_url}") reached urllib, whose
    # answer ("unknown url type: ${tasks_api_base_url}") named neither the
    # cause nor the variable to fix. Every path that turns a base URL into a
    # request validates it first.
    base_url = validate_base_url(base_url)
    url = f"{base_url.rstrip('/')}{path}"
    data = None
    # One credential-resolution path for the whole client: `_auth_headers`
    # resolves the per-call `token` override, then the agent-scoped token,
    # then the generic fallback.
    headers = _auth_headers(token)
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")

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

    def attempt():
        # The request is rebuilt per attempt: urllib mutates a Request
        # while it runs it, so reusing one across attempts is not safe.
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with opener.open(req, timeout=30) as resp:
            body = resp.read().decode("utf-8")
            return json.loads(body) if body else {}

    try:
        if method.upper() == "GET":
            # A GET is idempotent, so a transient gateway failure may be
            # retried. A write may not: a request that failed in transit
            # may still have been applied, so retrying it can double-apply
            # it. See the retry contract above.
            return _read_with_transient_retry(attempt, context=f"API {method} {path}")
        return attempt()
    except Exception as e:  # noqa: BLE001
        print(f"API {method} {path} failed: {e}", file=sys.stderr)
        raise


# ---------------------------------------------------------------------------
# Transient-read retry (the Fly restart window)
# ---------------------------------------------------------------------------
#
# The Tasks API is served by a single Fly Machine
# (`sindustries-platform-production`). A Fly *secret write* - `flyctl secrets
# set` - is implemented as a restart-only Machine deployment: the running
# Machine is replaced. The production deploy workflow writes secrets on every
# deploy (`.github/workflows/deploy-production-platform.yml`, step "Provision
# the production platform app and its secrets"), and the repo documents the
# restart explicitly (`infra/cloud/platform/platform-provision-secrets.mjs`:
# "`flyctl secrets set` does not just write the values: it also restarts ...").
#
# While the Machine is restarting, the Fly edge cannot reach it and answers
# every request with HTTP 502. That is not a statement about the request: it
# is the edge saying "the app behind me is briefly gone".
#
# Measured on 2026-12-30 (the Task Lobsters soft-fail, cron
# `3c2fa067-73a6-4c2d-a23b-71c78f3418c3`): Fly release v95 was created at
# 18:57:31Z (the secret write), the Machine's `updated_at` became 18:57:38Z
# (the restart landed), and the Lobster's 9 per-task reads plus the content
# Lobster's discovery read all answered 502 in one burst at the end of the
# sweep. The content Lobster wrote a 0-BYTE capture because its discovery read
# never returned a body.
#
# The contract:
#
# - Only idempotent reads retry. A GET can be retried safely; a POST/PATCH/
#   DELETE cannot - a request that failed in transit may still have been
#   applied, so a blind retry can double-apply it.
# - Only gateway-class statuses retry: 502, 503, 504. A 4xx is deterministic
#   (a bad credential, a missing task, a conflicting state) and retrying it
#   only wastes the budget.
# - 429 is deliberately NOT retried: a rate limit is a signal to slow down,
#   and retrying it from a many-task sweep amplifies the pressure that
#   caused it.
# - The budget is bounded: one read retries for at most
#   RETRY_BUDGET_SECONDS of sleeping, which covers the measured restart
#   window with margin.
# - A sustained outage fails fast: after CONSECUTIVE_EXHAUSTED_LIMIT
#   consecutive reads have each burned the whole budget, further reads fail
#   immediately instead of spending another minute each. Without this, a
#   many-task sweep against a dead API would spend a full minute per task
#   rediscovering that the API is down.
#
# The Rust half of the same contract lives in
# `agents/workflows/feature-task/src/api_retry.rs`, so both halves of the
# workflow survive the same restart window.

TRANSIENT_STATUSES = frozenset({502, 503, 504})
RETRY_BUDGET_SECONDS = 60.0
RETRY_DELAYS_SECONDS = (1.0, 2.0, 4.0, 8.0, 15.0, 15.0, 15.0)
CONSECUTIVE_EXHAUSTED_LIMIT = 3

# Consecutive reads that exhausted their budget. Reset by any successful
# read. The limit is enforced AFTER an attempt fails (see
# `_read_with_transient_retry`), so the client always probes once more and
# can recover.
_transient_exhausted = 0


def _is_transient_exception(exc: BaseException) -> bool:
    """Is this failure one that a later attempt might not have?"""
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code in TRANSIENT_STATUSES
    if isinstance(exc, urllib.error.URLError):
        # A connection refused/reset, a DNS failure or a CONNECT timeout says
        # nothing about whether the server is up. urllib wraps the connect
        # phase in URLError.
        return True
    if isinstance(exc, (socket.timeout, TimeoutError)):
        # A timeout raised while reading the RESPONSE BODY is NOT a URLError:
        # urllib's error wrapping covers the request/connect phase only, so a
        # body read that times out escapes as socket.timeout (an OSError).
        # It is the same class of event as a dropped connection, so it is
        # transient too.
        return True
    return False


def _read_with_transient_retry(read, *, context: str):
    """Run ``read`` with a bounded retry budget for transient failures.

    ``read`` performs ONE attempt. A transient failure is retried with
    backoff until the budget runs out; any other failure propagates
    immediately and unchanged.
    """
    global _transient_exhausted

    deadline = time.monotonic() + RETRY_BUDGET_SECONDS
    delay_index = 0
    while True:
        try:
            value = read()
        except Exception as exc:  # noqa: BLE001
            if not _is_transient_exception(exc):
                raise
            if _transient_exhausted >= CONSECUTIVE_EXHAUSTED_LIMIT:
                # This attempt WAS the probe: the API may have recovered
                # since the last exhausted read. It did not, so fail fast
                # rather than spending another full budget.
                #
                # The limit is checked HERE, after the attempt, and never
                # before it. Checking it before the attempt would make the
                # client permanently blind: no request would ever be made
                # again, so the counter could never reset and a recovered
                # API would still be reported as unreachable forever. The
                # Rust half (api_retry.rs::with_transient_retry) makes the
                # same check in the same place, and the two halves must stay
                # identical.
                raise RuntimeError(
                    f"{context}: the Tasks API was unreachable across "
                    f"{_transient_exhausted} consecutive reads, each using the full "
                    f"{RETRY_BUDGET_SECONDS:g}s retry budget; failing fast rather than "
                    f"retrying again"
                ) from exc
            delay = RETRY_DELAYS_SECONDS[min(delay_index, len(RETRY_DELAYS_SECONDS) - 1)]
            delay_index += 1
            if time.monotonic() + delay > deadline:
                _transient_exhausted += 1
                raise
            time.sleep(delay)
            continue
        _transient_exhausted = 0
        return value


# ---------------------------------------------------------------------------
# Conditional list reads (task a610bbf9)
# ---------------------------------------------------------------------------
#
# The Tasks API answers a list read with a query-specific ``ETag`` and a
# ``304 Not Modified`` when the request carries a matching ``If-None-Match``
# (services/tasks-api/src/routes/tasks/_etag.ts). A 304 costs a few bytes
# instead of the full summary payload.
#
# Almost every automation caller is a short-lived process (a heartbeat, a
# cron, one Lobster pass), so the validator and the last-good body have to
# survive *between* processes. A process-memory cache would never hit, so the
# cache is a durable file:
#
#     ~/.openclaw/cache/tasks-api/<agent>/list-responses-v1.json
#
# The file holds derived, disposable operational state only: the list body the
# caller could already read, plus the validator. It never holds a credential.
#
# Two namespaces sit above the query key, and both are load-bearing:
#
#   * the base URL, so a local, staging and production read cannot collide;
#   * the authorization scope, because task data is per-user. The server sets
#     ``Vary: Authorization``; a client that reused one caller's body for a
#     caller with a different credential would be a cross-user data leak.
#
# Deleting the file is the recovery action: the next read is an ordinary 200.

LIST_CACHE_VERSION = 1
LIST_CACHE_FILENAME = "list-responses-v1.json"
LIST_CACHE_ENV_VAR = "TASKS_API_LIST_CACHE_PATH"


class ListCacheProtocolError(RuntimeError):
    """The server answered ``304`` for a request that carried no cached entry.

    A conditional read is only ever sent when a structurally valid entry
    exists, so a 304 without one means the server answered a request the
    client never made conditionally. Returning empty data or re-querying
    would both hide that, so it is raised.
    """


def list_cache_path() -> pathlib.Path:
    """Resolve the durable list-response cache file for this caller.

    ``TASKS_API_LIST_CACHE_PATH`` overrides the location (tests and
    operators use it). The default is per agent, so two agents never share
    one file; a caller with no agent identity falls back to ``default``.
    """
    override = (os.getenv(LIST_CACHE_ENV_VAR) or "").strip()
    if override:
        return pathlib.Path(override).expanduser()
    agent = resolve_agent_id() or "default"
    return pathlib.Path.home() / ".openclaw" / "cache" / "tasks-api" / agent / LIST_CACHE_FILENAME


def list_cache_scope_id(headers: dict | None) -> str:
    """A stable, non-reversible label for the authorization scope of a read.

    The credential itself is never stored or logged — only a short digest of
    the ``Authorization`` header, so two callers with different credentials
    can never read each other's cached body out of a shared namespace.
    """
    for key, value in (headers or {}).items():
        if key.lower() == "authorization":
            auth = value or ""
            if not auth:
                return "anon"
            return hashlib.sha256(auth.encode("utf-8")).hexdigest()[:16]
    return "anon"


def normalized_list_path(params: dict) -> str:
    """Build the canonical ``/tasks?...`` key for a list query.

    Parameters are sorted so two calls that mean the same query produce one
    key regardless of the order the caller assembled them in, and the key is
    the exact path that goes on the wire — the cache entry is the request,
    not a summary of it.
    """
    return "/tasks?" + urllib.parse.urlencode(sorted(params.items()))


def _canonical_query_without_status(params: dict) -> str:
    """The canonical server query, minus any status filter.

    The server takes ONE status per query, so a multi-status read is
    "this query, once per status" and a client-side status filter is
    "this query, then keep the rows whose status matches". Folding the
    statuses into the query string would describe a request the server
    never received, and a reader who re-ran it would get a DIFFERENT
    population — the three-incompatible-numbers disease AC2 exists to end.
    The statuses are reported separately, with WHERE they were applied.
    """
    return normalized_list_path(
        {k: v for k, v in (params or {}).items() if k != "status"}
    ).removeprefix("/tasks?")


@contextlib.contextmanager
def _cache_lock(path: pathlib.Path, *, exclusive: bool):
    """Hold an advisory lock on the cache file for the duration of the block.

    Concurrent agent processes share one file. Without the lock, two
    read-modify-write cycles can erase each other's entries, so reads take a
    shared lock and writes an exclusive one.
    """
    lock_path = path.with_name(path.name + ".lock")
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    except OSError:
        # A cache that cannot be locked is a cache miss, never a reason to
        # fail the read.
        yield
        return
    try:
        fcntl.flock(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _load_cache(path: pathlib.Path) -> dict:
    """Read the cache envelope. Anything unreadable is an empty cache."""
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, ValueError):
        return {}
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        return {}
    if not isinstance(data, dict) or data.get("version") != LIST_CACHE_VERSION:
        return {}
    if not isinstance(data.get("origins"), dict):
        return {}
    return data


def _store_cache(path: pathlib.Path, cache: dict) -> None:
    """Write the cache atomically and privately.

    The payload is written to a sibling temporary file, flushed, locked down
    to ``0600`` and then moved into place with ``os.replace``, so a reader
    never sees a partial file and a crash never leaves one behind.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(cache, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


# ---------------------------------------------------------------------------
# Batched cache writes (task d141bdf5)
# ---------------------------------------------------------------------------
#
# The write path above re-serialises the WHOLE envelope for a single entry
# update, so a hydration pass that conditionally reads N tasks writes N
# whole cache files: on a real per-agent file of ~1.9 MB that is ~380 MB
# written and fsynced for one audit run that changes a few hundred small
# deltas.
#
# The fix keeps the atomicity and the lock discipline (the batch takes the
# SAME exclusive lock, and still writes through a sibling temp file -> flush
# -> fsync -> chmod 0600 -> os.replace) and changes only WHEN the whole-file
# write happens: a batch collects the entry updates in memory and writes each
# affected file ONCE when the pass ends.

_NO_STAGED = object()


class _CacheWriteBatch:
    """Collect cache entry updates; write each cache file once on flush."""

    def __init__(self) -> None:
        self._pending: dict[pathlib.Path, dict[tuple[str, str, str], dict | None]] = {}

    def stage(
        self,
        path: pathlib.Path,
        origin: str,
        scope: str,
        key: str,
        entry: dict | None,
    ) -> None:
        """Record one entry update (an eviction when ``entry`` is ``None``)."""
        self._pending.setdefault(pathlib.Path(path), {})[(origin, scope, key)] = entry

    def staged(self, path: pathlib.Path, origin: str, scope: str, key: str):
        """Return the staged update for a key, or ``_NO_STAGED``."""
        pending = self._pending.get(pathlib.Path(path))
        if not pending:
            return _NO_STAGED
        return pending.get((origin, scope, key), _NO_STAGED)

    def flush(self) -> None:
        """Write every affected cache file exactly once."""
        for path, updates in self._pending.items():
            try:
                with _cache_lock(path, exclusive=True):
                    cache = _load_cache(path)
                    origins = cache.get("origins")
                    origins = dict(origins) if isinstance(origins, dict) else {}
                    for (origin, scope, key), entry in updates.items():
                        _apply_cache_entry(origins, origin, scope, key, entry)
                    _store_cache(path, {"version": LIST_CACHE_VERSION, "origins": origins})
            except OSError:
                # A cache that cannot be written is not a reason to fail the pass.
                continue


_CACHE_BATCH: "_CacheWriteBatch | None" = None


@contextlib.contextmanager
def cache_write_batch():
    """Hold cache writes until the end of a hydration pass.

    A conditional read that returns a validator refreshes one cache entry.
    Unbatched, each refresh re-serialises the WHOLE cache file, so a pass
    that reads N tasks pays N whole-file writes. Inside this context the
    updates are staged in memory and each affected file is written ONCE when
    the outermost context exits -- including when the pass raises.

    Reads inside the batch still see their own staged updates, so a batch
    never replays a stale body for an entry it just wrote.
    """
    global _CACHE_BATCH
    if _CACHE_BATCH is not None:
        # A nested batch joins the outer one; the outermost scope owns the flush.
        yield _CACHE_BATCH
        return
    batch = _CacheWriteBatch()
    _CACHE_BATCH = batch
    try:
        yield batch
    finally:
        _CACHE_BATCH = None
        batch.flush()


def _apply_cache_entry(
    origins: dict, origin: str, scope: str, key: str, entry: dict | None
) -> None:
    """Apply one entry update (or eviction) to the origins map in place."""
    scope_map = origins.get(origin)
    scope_map = dict(scope_map) if isinstance(scope_map, dict) else {}
    inner = scope_map.get(scope)
    inner = dict(inner) if isinstance(inner, dict) else {}
    if entry is None:
        inner.pop(key, None)
    else:
        inner[key] = entry
    if inner:
        scope_map[scope] = inner
    else:
        scope_map.pop(scope, None)
    if scope_map:
        origins[origin] = scope_map
    else:
        origins.pop(origin, None)


def _reusable_entry(entry: object) -> dict | None:
    """Return the replayable view of a cache entry, or ``None`` for a miss."""
    if not isinstance(entry, dict):
        return None
    etag = entry.get("etag")
    body = entry.get("body")
    # An entry is reusable only when it carries BOTH a validator and a body.
    # A partial entry is a miss, so it can never be replayed as a truth.
    if not isinstance(etag, str) or not etag.strip():
        return None
    if not isinstance(body, dict):
        return None
    return {"etag": etag, "body": body}


def list_cache_lookup(path: pathlib.Path, origin: str, scope: str, key: str) -> dict | None:
    """Return the cached entry for one query, or ``None`` for a miss."""
    batch = _CACHE_BATCH
    if batch is not None:
        staged = batch.staged(path, origin, scope, key)
        if staged is not _NO_STAGED:
            if staged is None:
                # Evicted inside the active batch: the entry is gone.
                return None
            return _reusable_entry(staged)
    try:
        with _cache_lock(path, exclusive=False):
            cache = _load_cache(path)
    except OSError:
        return None
    scope_map = ((cache.get("origins") or {}).get(origin) or {}).get(scope) or {}
    return _reusable_entry(scope_map.get(key))


def list_cache_store(
    path: pathlib.Path, origin: str, scope: str, key: str, entry: dict | None
) -> None:
    """Replace (or evict) one cache entry under an exclusive lock.

    ``entry=None`` evicts. Eviction matters for a ``200`` that carries no
    validator: the response is live and correct, but it is not reusable, so
    the older entry for that query must not survive it.
    """
    batch = _CACHE_BATCH
    if batch is not None:
        # Inside a batch the update is staged; the file is written once when
        # the batch ends, not once per entry.
        batch.stage(path, origin, scope, key, entry)
        return
    try:
        with _cache_lock(path, exclusive=True):
            cache = _load_cache(path)
            origins = cache.get("origins") if isinstance(cache.get("origins"), dict) else {}
            origins = dict(origins)
            _apply_cache_entry(origins, origin, scope, key, entry)
            _store_cache(path, {"version": LIST_CACHE_VERSION, "origins": origins})
    except OSError:
        # A cache that cannot be written is not a reason to fail the read.
        return


def _proxy_free_opener():
    """An opener that never traverses the secret-egress proxy.

    The ambient HTTP_PROXY/HTTPS_PROXY exists to substitute protected secret
    sentinels into requests bound for approved *external* destinations.
    TASKS_API_BASE_URL is always a local service call, and the proxy refuses
    non-allowlisted destinations with a 502 that reads like an outage.
    """
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def conditional_get_json(
    base_url: str,
    path: str,
    headers: dict | None = None,
    *,
    fresh: bool = False,
    cache_path: str | pathlib.Path | None = None,
) -> tuple[int, dict, bool]:
    """GET ``path`` with conditional-read support.

    Returns ``(status, body, served_from_cache)``. ``status`` is ``304``
    when the server confirmed the cached body is still current, and ``200``
    for a live response.

    ``fresh=True`` sends no validator — that is the supported
    write-then-verify path — but a successful ``200`` still refreshes the
    cache, so the next conditional read is cheap.

    The cache is never an offline fallback: only a server-confirmed ``304``
    authorises reuse. Every other failure propagates, and the last-good body
    is left untouched.
    """
    base = base_url.rstrip("/")
    url = f"{base}{path}"
    file_path = pathlib.Path(cache_path) if cache_path else list_cache_path()
    origin = base
    scope = list_cache_scope_id(headers)
    entry = None if fresh else list_cache_lookup(file_path, origin, scope, path)

    request_headers = dict(headers or {})
    if entry:
        request_headers["if-none-match"] = entry["etag"]

    opener = _proxy_free_opener()

    def attempt():
        # Rebuilt per attempt: urllib mutates a Request while it runs it.
        req = urllib.request.Request(url, headers=request_headers, method="GET")
        with opener.open(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}, resp.headers.get("ETag")

    try:
        # A GET is idempotent, so a transient gateway failure may be
        # retried. A 304 is NOT transient: it is the conditional-read
        # success, and it propagates to the handler below unchanged.
        body, etag = _read_with_transient_retry(attempt, context=f"API GET {path}")
    except urllib.error.HTTPError as exc:
        if exc.code == 304:
            if entry is None:
                raise ListCacheProtocolError(
                    f"the server answered 304 Not Modified for {path} but no cached "
                    "entry existed to replay; the conditional read contract is broken"
                ) from exc
            return 304, entry["body"], True
        print(f"API GET {path} failed: {exc}", file=sys.stderr)
        raise
    except Exception as e:  # noqa: BLE001
        print(f"API GET {path} failed: {e}", file=sys.stderr)
        raise

    if isinstance(body, dict) and isinstance(etag, str) and etag.strip():
        list_cache_store(file_path, origin, scope, path, {"etag": etag, "body": body})
    else:
        # A 200 with no validator is live and correct but not reusable, so
        # any older entry for this query is dropped rather than left to
        # answer a later conditional read.
        list_cache_store(file_path, origin, scope, path, None)
    return 200, body if isinstance(body, dict) else {}, False


def _auth_headers(token: str | None = None) -> dict:
    """Request headers carrying the resolved Tasks API credential."""
    headers = {"content-type": "application/json"}
    # Per-call `token` overrides automatic agent-scoped resolution. The
    # generic TASKS_API_APPROVAL_TOKEN remains the fallback for callers
    # without an identifiable agent.
    resolved = (token if token is not None else resolve_default_token()).strip()
    if resolved:
        headers["authorization"] = f"Bearer {resolved}"
    return headers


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
    return validate_base_url(os.getenv("TASKS_API_BASE_URL") or "")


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
    # Validate on THIS path too: a caller that passes an explicit base_url
    # never goes through `get_base_url()`, so without this line the explicit
    # value reached urllib unvalidated.
    base = validate_base_url(base_url or get_base_url())
    resp = api_request("GET", base, f"/tasks/{task_id}")
    if isinstance(resp, dict) and "data" in resp:
        data = resp["data"]
        return data if isinstance(data, dict) else {}
    return resp if isinstance(resp, dict) else {}


# ---------------------------------------------------------------------------
# Conditional per-task projection reads (task feb028e2, client half)
# ---------------------------------------------------------------------------
#
# The compact workflow projection answers a conditional read: the server
# keeps a per-task revision and answers `304 Not Modified` when the request
# carries the matching `If-None-Match` (services/tasks-api/src/routes/tasks.ts,
# slice 4 of task feb028e2). A reader that never holds the validator pays
# the full payload on every pass, so the client keeps the validator and the
# last-good body in a durable file — the same envelope, lock discipline and
# atomic write as the list cache above, in its OWN file so a list entry and
# a projection entry can never be confused for one another.
#
# The cache is never an offline fallback: only a server-confirmed `304`
# authorises reuse of a stored body.

PROJECTION_CACHE_FILENAME = "projection-responses-v1.json"
PROJECTION_CACHE_ENV_VAR = "TASKS_API_PROJECTION_CACHE_PATH"


def projection_cache_path() -> pathlib.Path:
    """Resolve the durable projection-response cache file for this caller.

    ``TASKS_API_PROJECTION_CACHE_PATH`` overrides the location (tests and
    operators use it). The default is per agent, so two agents never share
    one file; a caller with no agent identity falls back to ``default``.
    """
    override = (os.getenv(PROJECTION_CACHE_ENV_VAR) or "").strip()
    if override:
        return pathlib.Path(override).expanduser()
    agent = resolve_agent_id() or "default"
    return pathlib.Path.home() / ".openclaw" / "cache" / "tasks-api" / agent / PROJECTION_CACHE_FILENAME


def get_workflow_projection(
    task_id: str,
    base_url: str | None = None,
    *,
    token: str | None = None,
    fresh: bool = False,
    cache_path: str | pathlib.Path | None = None,
) -> dict:
    """Fetch the compact workflow projection for one task, conditionally.

    Returns the projection dict; unwraps API 'data'. The projection is the
    detail route's strict subset with the comment thread replaced by the
    derived facts an automation client reads, so a client that only needs
    those facts does not have to pull the thread (task f597a4a3).

    The read is CONDITIONAL: the server answers `304 Not Modified` when the
    task has not changed since the validator this client holds, and the
    cached body is replayed. The validator and the last-good body live in a
    durable per-agent file, because every reader is a short-lived process (a
    heartbeat, a cron, one Lobster pass) and a process-memory cache would
    never hit between them.

    `fresh=True` sends no validator — the supported write-then-verify path,
    for a reader that must observe the effect of its own mutation — but a
    successful `200` still refreshes the cache, so the next conditional read
    is cheap.

    Only a server-confirmed `304` authorises reuse of a stored body: every
    other failure propagates, and the last-good body is left untouched.
    """
    base = (base_url or get_base_url()).rstrip("/")
    path = f"/tasks/{task_id}/workflow-projection"
    _status, body, _served_from_cache = conditional_get_json(
        base,
        path,
        headers=_auth_headers(token),
        fresh=fresh,
        cache_path=cache_path or projection_cache_path(),
    )
    if isinstance(body, dict) and "data" in body:
        data = body["data"]
        return data if isinstance(data, dict) else {}
    return body if isinstance(body, dict) else {}


def _list_query_params(
    limit: int = 20,
    status: str | None = None,
    assignee: str | None = None,
    blocked: bool | None = None,
    ready: bool | None = None,
    priority: str | None = None,
    q: str | None = None,
    workflow_gate_owner: str | None = None,
    attention_owner: str | None = None,
    **extra_params,
) -> dict:
    """Build the query parameters for one list request."""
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
    return params


def list_tasks_envelope(
    limit: int = 20,
    status: str | None = None,
    assignee: str | None = None,
    blocked: bool | None = None,
    ready: bool | None = None,
    priority: str | None = None,
    q: str | None = None,
    workflow_gate_owner: str | None = None,
    attention_owner: str | None = None,
    base_url: str | None = None,
    *,
    fresh: bool = False,
    token: str | None = None,
    **extra_params,
) -> dict:
    """Fetch one list page and return the server's raw envelope.

    The envelope is the server's own ``{"data": [...], "page": {...}}`` body,
    so a caller that needs the pagination metadata gets it without growing a
    second transport. This is the ONE conditional read path in the client:
    ``list_tasks`` and ``cmd_list`` both go through it.
    """
    base = base_url or get_base_url()
    params = _list_query_params(
        limit=limit,
        status=status,
        assignee=assignee,
        blocked=blocked,
        ready=ready,
        priority=priority,
        q=q,
        workflow_gate_owner=workflow_gate_owner,
        attention_owner=attention_owner,
        **extra_params,
    )
    path = normalized_list_path(params)
    _status, body, _from_cache = conditional_get_json(
        base, path, _auth_headers(token), fresh=fresh
    )
    return body if isinstance(body, dict) else {}


# A client-side page budget. Hitting it makes the read PARTIAL and the
# result says so; a partial read is never returned as a complete one.
MAX_TASK_READ_PAGES = 50


class TaskReadBudgetExceeded(RuntimeError):
    """A filtered read would have handed back a partial population.

    ``list_tasks`` answers with a bare list, so it has no way to say "this
    is only part of the population" — the rows would look exactly like a
    complete answer. A read that cannot be completed therefore RAISES
    instead of returning a truncated list dressed as a complete one
    (task ``1d2143a2`` AC6). Use ``list_tasks_with_census`` when the
    caller wants the completeness facts instead of a bare list.
    """


class _ReadBudget:
    """A page budget that is GLOBAL to one logical read.

    ``list_tasks(status=[...])`` reads one status at a time and merges the
    results, so a per-status budget would make the real ceiling
    ``limit x len(statuses) x pages`` and nobody computes that number. One
    budget, one read, one ``bounded`` flag.
    """

    def __init__(self, max_pages: int):
        self.max_pages = max(1, int(max_pages))
        self.pages_used = 0
        self.exhausted = False

    def take(self) -> bool:
        """Consume one page of the budget; False once the budget is gone."""
        if self.pages_used >= self.max_pages:
            self.exhausted = True
            return False
        self.pages_used += 1
        return True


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
    *,
    fresh: bool = False,
    token: str | None = None,
    max_pages: int = MAX_TASK_READ_PAGES,
    **extra_params,
) -> list:
    """List tasks with optional filters. Returns list of task dicts.

    COMPLETE, or LOUD. The read follows ``page.nextCursor`` to exhaustion,
    so a caller can never receive 20 rows and believe the population is 20
    (task ``1d2143a2`` AC1). ``limit`` is the PAGE SIZE now, not a cap on
    the population.

    A read that cannot be completed inside the client page budget RAISES
    ``TaskReadBudgetExceeded`` rather than returning a partial population
    dressed as a complete one (AC6). ``list_tasks_with_census`` is the
    same read without the bare-list shape: it returns the census (rows
    read / distinct tasks / pages / exhausted / bounded / filter) so a
    consumer can reconcile the numbers.

    The read is conditional: the client's durable cache holds the ETag and
    the last-good body for this exact query, so an unchanged board answers
    with a 304 instead of a full collection payload. ``fresh=True`` forces
    an unconditional read — that is the write-then-verify path.
    """
    read = list_tasks_with_census(
        limit=limit,
        status=status,
        assignee=assignee,
        blocked=blocked,
        ready=ready,
        priority=priority,
        q=q,
        workflow_gate_owner=workflow_gate_owner,
        attention_owner=attention_owner,
        base_url=base_url,
        fresh=fresh,
        token=token,
        max_pages=max_pages,
        **extra_params,
    )
    if read.bounded:
        census = read.census()
        sys.stderr.write(
            "[tasks-api] ERROR: filtered task read is PARTIAL and cannot be "
            f"returned as a complete population: {census}\n"
        )
        raise TaskReadBudgetExceeded(
            "filtered task read was PARTIAL and cannot be returned as a "
            f"complete population: {census}"
        )
    return read.rows


def list_tasks_degraded(*args, **kwargs) -> list:
    """Read a population and DEGRADE loudly instead of raising.

    A workflow caller that cannot carry a census must not CRASH on a
    bounded read — it must make the partialness visible. This reads
    through the completeness-aware paginator, writes a loud stderr line
    when the read was partial, and returns the rows that WERE read.

    ``list_tasks`` is the strict variant: it RAISES, because a bare list
    cannot say "this is partial". Use this one when the caller has a
    pipeline to finish and degrading loudly beats crashing.
    """
    read = list_tasks_with_census(*args, **kwargs)
    if read.bounded:
        sys.stderr.write(
            "[tasks-api] WARNING: PARTIAL task read — the population was NOT "
            f"read to exhaustion: {read.census()}\n"
        )
    return read.rows


def list_tasks_with_census(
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
    *,
    fresh: bool = False,
    token: str | None = None,
    max_pages: int = MAX_TASK_READ_PAGES,
    **extra_params,
) -> TaskReadResult:
    """The completeness-aware read behind ``list_tasks``.

    Same filter surface as ``list_tasks``, but the answer is a
    ``TaskReadResult``: the rows AND the census (rows read, distinct tasks,
    pages read, exhausted, bounded, the filter that was applied). A status
    LIST is read one status at a time — the server takes a single status
    per query — and merged under ONE global page budget.
    """
    base = (base_url or get_base_url()).rstrip("/")
    headers = _auth_headers(token)
    statuses = list(status) if isinstance(status, list) else ([status] if status else [])
    budget = _ReadBudget(max_pages)

    rows: list = []
    seen: set[str] = set()
    rows_read = 0
    pages_read = 0
    exhausted = True
    bounded = False
    # The canonical server query, WITHOUT the status. The server takes one
    # status per query, so a multi-status read is "this query, once per
    # status" — a query string that named every status would describe a
    # request the server never received.
    canonical_filters = _list_query_params(
        limit=limit,
        status=None,
        assignee=assignee,
        blocked=blocked,
        ready=ready,
        priority=priority,
        q=q,
        workflow_gate_owner=workflow_gate_owner,
        attention_owner=attention_owner,
        **extra_params,
    )
    server_filter = normalized_list_path(canonical_filters).removeprefix("/tasks?")

    for one_status in statuses or [None]:
        query_filters = dict(canonical_filters)
        if one_status is not None:
            query_filters["status"] = one_status
        page_read = _read_population(
            base,
            limit=limit,
            query_filters=query_filters,
            headers=headers,
            fresh=fresh,
            budget=budget,
        )
        for row in page_read.rows:
            task_id = row.get("id")
            if task_id is not None:
                if task_id in seen:
                    continue
                seen.add(task_id)
            rows.append(row)
        rows_read += page_read.rows_read
        pages_read += page_read.pages_read
        exhausted = exhausted and page_read.exhausted
        bounded = bounded or page_read.bounded
        if bounded:
            break

    return TaskReadResult(
        rows=rows,
        rows_read=rows_read,
        distinct_tasks=len(rows),
        pages_read=pages_read,
        exhausted=exhausted,
        bounded=bounded,
        filter=server_filter,
        truncated=rows_read != len(rows),
        population_tasks=len(rows),
        returned_tasks=len(rows),
        status_filter=",".join(str(s) for s in statuses),
        status_filter_applied="server" if statuses else "none",
    )


class TaskReadResult:
    """What a filtered read actually did, so a census can be reconciled.

    ``rows_read`` is every row the server handed back (the "573" number),
    ``distinct_tasks`` is the number of unique task ids in the population
    that was RETURNED (the "365" number). They differ when the server
    re-emits a band of rows across pages, which is what the gate-narrowing
    cursor does today.

    Two populations are named, because one number cannot describe both:
    ``population_tasks`` is the distinct task count of the population that
    was READ (before any client-side status filter), ``returned_tasks`` is
    the distinct task count of the rows the caller actually GOT (after it).
    ``truncated`` says whether the returned rows still correspond to
    everything that was read.

    A plain class, not a dataclass: this module is also loaded by path
    (importlib) by the tech-design scanner and its tests, and the dataclass
    decorator needs the module registered in `sys.modules` to resolve string
    annotations.
    """

    def __init__(
        self,
        rows: list,
        rows_read: int = 0,
        distinct_tasks: int = 0,
        pages_read: int = 0,
        exhausted: bool = False,
        bounded: bool = False,
        filter: str = "",
        truncated: bool = False,
        population_tasks: int | None = None,
        returned_tasks: int | None = None,
        status_filter: str = "",
        status_filter_applied: str = "none",
    ):
        self.rows = rows
        self.rows_read = rows_read
        self.distinct_tasks = distinct_tasks
        self.pages_read = pages_read
        self.exhausted = exhausted
        self.bounded = bounded
        self.filter = filter
        self.truncated = truncated
        self.population_tasks = len(rows) if population_tasks is None else population_tasks
        self.returned_tasks = len(rows) if returned_tasks is None else returned_tasks
        self.status_filter = status_filter
        self.status_filter_applied = status_filter_applied

    def census(self) -> dict:
        return {
            "rowsRead": self.rows_read,
            "populationTasks": self.population_tasks,
            "returnedTasks": self.returned_tasks,
            "distinctTasks": self.distinct_tasks,
            "pagesRead": self.pages_read,
            "exhausted": self.exhausted,
            "bounded": self.bounded,
            "filter": self.filter,
            "statusFilter": self.status_filter,
            "statusFilterApplied": self.status_filter_applied,
            "truncated": self.truncated,
        }


def _read_population(
    base: str,
    *,
    limit: int,
    query_filters: dict,
    headers: dict | None = None,
    fresh: bool = False,
    budget: "_ReadBudget | None" = None,
    fetch=None,
) -> TaskReadResult:
    """Follow ``page.nextCursor`` to exhaustion, de-duplicating by task id.

    ONE paginator for the whole client. A short page is NEVER a stop
    condition — the gate-narrowing route returns short pages that still have
    more to read (the server's batch bound). Only ``hasNextPage === false``
    means the source is exhausted.

    The no-progress guard (tech design D4) ends the read when a page adds
    zero new distinct ids, or when the cursor repeats: fifty pages of a
    stuck cursor is fifty wasted calls and a silently wrong population.

    ``fetch(query) -> body`` is the transport seam. It defaults to this
    module's conditional read (the same one the scanner uses), so there is
    ONE paginator and ONE transport, not two.
    """
    budget = budget or _ReadBudget(MAX_TASK_READ_PAGES)

    # The default transport is AUTHENTICATED. A caller that does not pass
    # headers gets this module's resolved credential — not an anonymous
    # read that only works because the server is lenient today.
    if headers is None:
        headers = _auth_headers(None)

    if fetch is None:
        def fetch(query: dict) -> dict:
            path = normalized_list_path(query)
            _status, body, _from_cache = conditional_get_json(
                base, path, headers, fresh=fresh
            )
            return body or {}

    rows_read = 0
    pages_read = 0
    cursor: str | None = None
    seen_cursors: set[str] = set()
    exhausted = False
    bounded = False
    seen: dict = {}

    while True:
        if not budget.take():
            bounded = True
            break
        query = dict(query_filters or {})
        query.setdefault("limit", str(limit))
        if cursor:
            query["cursor"] = cursor
        body = fetch(query) or {}
        rows = body.get("data") if isinstance(body, dict) else None
        rows = rows if isinstance(rows, list) else []
        meta = body.get("page") if isinstance(body, dict) else None
        meta = meta if isinstance(meta, dict) else {}

        pages_read += 1
        rows_read += len(rows)
        added = 0
        for row in rows:
            task_id = row.get("id")
            if task_id is None:
                continue
            if task_id not in seen:
                seen[task_id] = row
                added += 1

        has_next = bool(meta.get("hasNextPage"))
        next_cursor = meta.get("nextCursor")
        if not has_next:
            exhausted = True
            break
        if not next_cursor:
            # The server says there is more but gave no cursor to get it.
            # The read is PARTIAL and must say so.
            bounded = True
            break
        if added == 0 or next_cursor in seen_cursors:
            # No-progress guard: the cursor is not advancing, so another
            # page would read the same rows again.
            bounded = True
            break
        seen_cursors.add(next_cursor)
        cursor = next_cursor

    population = list(seen.values())
    status_filter = str((query_filters or {}).get("status") or "")
    return TaskReadResult(
        rows=population,
        rows_read=rows_read,
        distinct_tasks=len(population),
        pages_read=pages_read,
        exhausted=exhausted,
        bounded=bounded,
        filter=_canonical_query_without_status(query_filters),
        truncated=rows_read != len(population),
        population_tasks=len(population),
        returned_tasks=len(population),
        status_filter=status_filter,
        status_filter_applied="server" if status_filter else "none",
    )


def list_tasks_complete(
    base_url: str | None = None,
    *,
    limit: int = 100,
    include_archived: bool | None = None,
    statuses: list[str] | None = None,
    max_pages: int = MAX_TASK_READ_PAGES,
    fetch_page=None,
    headers: dict | None = None,
    **params,
) -> TaskReadResult:
    """Read the WHOLE population, or say loudly that it is partial.

    Follows ``page.nextCursor`` until the server says ``hasNextPage`` is
    false, de-duplicates by task id at the paginator boundary, and reports
    rows read / distinct tasks / pages / exhausted / bounded / filter.

    A short page is NEVER a stop condition: the gate-narrowing route returns
    short pages that still have more to read (the server's batch bound).

    ``fetch_page(query) -> body`` is the transport seam. It defaults to this
    module's conditional read (the same one the scanner uses), so there is
    ONE paginator and ONE transport, not two.
    """
    base = (base_url or get_base_url()).rstrip("/")

    # The SERVER query. The status filter is NOT in it: the server takes one
    # status per query, so the statuses are applied to the rows AFTER the
    # read and are reported separately, with WHERE they were applied.
    query_filters = dict(params)
    query_filters["limit"] = str(limit)
    if include_archived is not None:
        query_filters["includeArchived"] = "true" if include_archived else "false"

    read = _read_population(
        base,
        limit=limit,
        query_filters=query_filters,
        headers=headers,
        budget=_ReadBudget(max_pages),
        fetch=fetch_page,
    )
    population_tasks = read.population_tasks
    if statuses:
        allowed = set(statuses)
        read.rows = [t for t in read.rows if (t.get("status") or "") in allowed]
    returned_tasks = len(read.rows)

    # Every count now names a POPULATION: the population that was read
    # (pre-filter) and the rows that were returned (post-filter). One
    # number cannot describe both, and a reader who cannot reconcile the
    # two is exactly the reader AC2 was written for.
    read.population_tasks = population_tasks
    read.returned_tasks = returned_tasks
    read.distinct_tasks = returned_tasks
    read.status_filter = ",".join(str(s) for s in statuses) if statuses else ""
    read.status_filter_applied = "client" if statuses else "none"
    # `truncated` describes the RETURNED rows against everything that was
    # read: a de-duplicated duplicate AND a client-side filter that dropped
    # rows both mean the returned rows no longer correspond to the rows read.
    read.truncated = (read.rows_read != population_tasks) or (
        returned_tasks != population_tasks
    )
    return read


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
    """Fetch tasks across multiple statuses, one API call per status.

    Each status is its own query and therefore its own cache entry, so an
    unchanged status costs a 304 rather than a full collection query. The
    read goes through the shared conditional transport — there is no second
    list implementation in this client.
    """
    seen: set[str] = set()
    result = []
    filters = {k: v for k, v in (extra_q or {}).items() if k != "limit"}
    for status in statuses:
        envelope = list_tasks_envelope(limit=limit, status=status, base_url=base, **filters)
        for task in envelope.get("data") or []:
            tid = task.get("id", "")
            if tid and tid not in seen:
                seen.add(tid)
                result.append(task)
    return result


def cmd_list(args):
    base = get_base_url()
    fresh = bool(getattr(args, "fresh", False))
    # Heartbeat view: all Acceptance, Doing, Ready, plus 10 from Open
    if getattr(args, "heartbeat", False):
        # `--limit` is a PAGE SIZE now, not a cap, so this view is the whole
        # population. The census rides along with the rows: a reader can see
        # whether the read was complete without asking the server again.
        tasks: list = []
        census: list[dict] = []
        for status in ["acceptance", "doing", "ready"]:
            read = list_tasks_with_census(
                limit=args.limit, status=status, base_url=base, fresh=fresh
            )
            tasks.extend(read.rows)
            census.append(read.census())
        read = list_tasks_with_census(
            limit=10, status="open", base_url=base, fresh=fresh
        )
        tasks.extend(read.rows)
        census.append(read.census())
        if any(bool(entry.get("bounded")) for entry in census):
            sys.stderr.write(
                "[tasks-api] ERROR: heartbeat read is PARTIAL — the population "
                f"was NOT read to exhaustion: {census}\n"
            )
        print(json.dumps({"data": tasks, "readCompleteness": census}, indent=2))
        return

    filters: dict = {}
    if args.priority:
        filters["priority"] = args.priority
    if args.q:
        filters["q"] = args.q
    if getattr(args, "assignee", None):
        filters["assignee"] = args.assignee
    if getattr(args, "blocked", None):
        filters["blocked"] = args.blocked == "true"
    if getattr(args, "ready", None):
        filters["ready"] = args.ready == "true"

    statuses: list[str] = args.status or []

    if getattr(args, "workflow_gate_owner", None):
        filters["workflow_gate_owner"] = args.workflow_gate_owner
    if getattr(args, "attention_owner", None):
        filters["attention_owner"] = args.attention_owner

    if len(statuses) > 1:
        # Multi-status: group output by status, include blocking comment per task
        groups: dict[str, list] = {}
        for status in statuses:
            envelope = list_tasks_envelope(
                limit=args.limit, status=status, base_url=base, fresh=fresh, **filters
            )
            groups[status] = envelope.get("data") or []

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
        envelope = list_tasks_envelope(
            limit=args.limit, status=statuses[0], base_url=base, fresh=fresh, **filters
        )
        print(json.dumps(envelope, indent=2))
    else:
        envelope = list_tasks_envelope(limit=args.limit, base_url=base, fresh=fresh, **filters)
        print(json.dumps(envelope, indent=2))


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
    l.add_argument("--fresh", action="store_true",
                   help="Bypass the cached list response and force an unconditional GET "
                        "(use after a write, when the next read must not be served from cache)")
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
    try:
        args.func(args)
    except TaskReadBudgetExceeded as exc:
        # A bounded read is LOUD, not a traceback: the command says why it
        # could not produce a complete population and exits non-zero.
        sys.stderr.write(f"[tasks-api] ERROR: {exc}\n")
        raise SystemExit(3)


if __name__ == "__main__":
    main()
