"""Validate the Tasks API base URL before any request is attempted.

A base URL that is still an UNEXPANDED TEMPLATE (``${tasks_api_base_url}``
and friends) reaches urllib as a literal string, and urllib answers
"unknown url type: ${tasks_api_base_url}" - a message that names neither the
variable nor the cause, so the failure reads like a network fault rather than
a substituted-in-the-wrong-place placeholder. On 2026-12-18 that exact shape
took down BOTH Task Lobsters runs (feature and content) at once: the captured
JSON files were empty, stderr showed the urllib error, and the run summary
blamed "the data source" rather than the substituted value.

The check lives here so every caller shares ONE definition:
``agents/skills/ops/tasks-api/tasks_api_client.py`` (the content lobster and
the Tasks API client surface) and ``agents/workflows/feature-task/run.py`` (the
feature lobster) both route their base URL through it.

The guard is deliberately narrow - it rejects only values that are clearly not
a URL, and it does NOT try to validate reachability, which is the request's
job. It fails closed with a message that names the cause, the variable that
must hold the value, and where that value must come from.
"""

from __future__ import annotations

__all__ = ["validate_base_url"]


def validate_base_url(base: str, *, source: str = "TASKS_API_BASE_URL") -> str:
    """Return ``base`` if it is a usable http(s) URL, else fail closed.

    ``source`` names the variable the value came from, so the error message
    points at the thing to fix rather than at the symptom.
    """
    value = (base or "").strip()
    if not value:
        raise SystemExit(
            f"{source} is required: it must hold the Tasks API base URL "
            "(e.g. https://tasks-api.sindustries.co.nz/api/v1) in "
            "~/.openclaw/.env before the caller is invoked."
        )
    if "${" in value or (value.startswith("$") and not value.startswith("//")):
        raise SystemExit(
            f"{source} holds an UNEXPANDED PLACEHOLDER ({value!r}), not a URL. "
            "The value was substituted literally instead of being expanded. "
            "Set the literal URL in ~/.openclaw/.env and source it "
            "(`set -a; . ~/.openclaw/.env; set +a`) before the caller runs - "
            "do not pass a template expression as the value."
        )
    # urllib is case-INSENSITIVE about the scheme ("HTTPS://host" is a valid
    # URL for it), so this comparison has to be too - otherwise the guard
    # rejects a URL that urllib would have accepted.
    if not value.lower().startswith(("http://", "https://")):
        raise SystemExit(
            f"{source} is not an http(s) URL ({value!r}). It must start with "
            "http:// or https:// - e.g. https://tasks-api.sindustries.co.nz/api/v1."
        )
    return value
