//! HTTP client + envelope I/O surface for the feature-task workflow lobster.
//!
//! Extracted from `main.rs` (2026-W37 audit, finding A3: "Feature-task
//! `main.rs` remains a 7,796-line / 160-item god file"). This module hosts
//! the `ApiStatusError` structured error + its `Display`/`Error` impls,
//! the `Envelope` constructor (`output`) + stdin reader (`read_envelope`),
//! the `ureq`-backed HTTP helpers (`api_get`, `api_get_task`,
//! `authenticated_api_patch_request`, `api_patch`, `api_delete`,
//! `handle_api_result`, `api_status_error`), the lobster service token
//! resolver (`lobster_service_token`) + comment posting (`add_comment`),
//! and the `SPEC_CHECKSUM_MISMATCH` extractor
//! (`spec_checksum_mismatch_message`).
//!
//! `pub(crate)` surface (consumed by `main.rs`, `verify_delivery.rs`,
//! `feedback_aggregate.rs`, `post_merge.rs`, `brain_spec_lifecycle.rs`,
//! `product_spec_parsing.rs`, and the `mod tests` blocks in those
//! modules):
//!
//! - `output` — build the JSON envelope returned to stdout.
//! - `read_envelope` — read the previous-stage envelope from stdin.
//! - `api_get_task` — GET `/tasks/:id`.
//! - `api_patch` — PATCH `/tasks/:id` with `TASKS_API_APPROVAL_TOKEN`
//!   bearer (revoking or upserting structured approvals).
//! - `api_reconcile_attention` — POST the workflow-owned attention stack
//!   reconciliation with an actor/reason-bearing note.
//! - `api_delete` — DELETE helper used to revoke a structured
//!   TaskApproval row (e.g. `DELETE /tasks/:id/approvals/spec` on spec
//!   drift).
//! - `add_comment` — POST a comment via the lobster's own service token.
//! - `spec_checksum_mismatch_message` — extract the `SPEC_CHECKSUM_MISMATCH`
//!   409 message from an API error.
//! - `ApiStatusError` (struct + `Display` + `Error`) — the structured
//!   surface used by `brain_spec_lifecycle::block_on_spec_drift_fluid` and
//!   the spec-resync flow.
//!
//! Private to this module:
//!
//! - `api_get` — internal generic JSON wrapper for `api_get_task`.
//! - `authenticated_api_get_request` - a GET request that carries the bearer
//!   header. Used by the list and analytics reads.
//! - `lobster_authorization_header` - the `Authorization` header value for
//!   the Lobster's own per-task reads. Every conditional read goes through
//!   it.
//! - `authenticated_api_patch_request` — sets the bearer header.
//! - `handle_api_result` — flattens `ureq::Error::Status` into
//!   `ApiStatusError`.
//! - `api_status_error` — builds `ApiStatusError` from a non-2xx
//!   `ureq::Response`.
//! - `lobster_service_token` — `FEATURE_TASK_LOBSTER_TOKEN` (actor
//!   `feature_task_lobster`) preferred; falls back to
//!   `TASKS_API_APPROVAL_TOKEN` (actor `Quinn`) when the per-agent
//!   token isn't provisioned yet.

use crate::{Envelope, LobsterState, Task};
use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fmt,
    io::{self, Read},
};

/// Structured representation of a non-2xx response from the Tasks API.
/// Carries the HTTP status, an optional machine-readable error code
/// (e.g. `SPEC_CHECKSUM_MISMATCH`), and the human-readable message.
/// Used by `spec_checksum_mismatch_message` and by `Display`/`Error`
/// impls so `anyhow!` chains surface the API context.
#[derive(Debug)]
pub(crate) struct ApiStatusError {
    status: u16,
    code: Option<String>,
    message: String,
}

impl fmt::Display for ApiStatusError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.code {
            Some(code) => write!(f, "API returned {} {code}: {}", self.status, self.message),
            None => write!(f, "API returned {}: {}", self.status, self.message),
        }
    }
}

impl std::error::Error for ApiStatusError {}

/// Build the JSON envelope the lobster writes to stdout for every stage
/// handler. Centralized here so the constructor signature stays in one
/// place (callers pass `(criteria_met, already_past, action_taken,
/// task, lobster_state, failures)` rather than constructing the
/// `Envelope` literal directly).
pub(crate) fn output(
    criteria_met: bool,
    already_past: bool,
    action_taken: &str,
    task: Task,
    lobster_state: LobsterState,
    failures: Vec<String>,
) -> Envelope {
    Envelope {
        criteria_met,
        already_past,
        action_taken: action_taken.to_string(),
        task,
        lobster_state,
        failures,
    }
}

/// Read the previous-stage envelope from stdin. Each stage handler
/// consumes its predecessor's JSON envelope and emits a new one to
/// stdout.
pub(crate) fn read_envelope() -> Result<Envelope> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    serde_json::from_str(input.trim()).context("expected JSON envelope on stdin")
}

pub(crate) fn api_get<T: for<'de> Deserialize<'de>>(base_url: &str, path: &str) -> Result<T> {
    // The Tasks API is Clerk-gated: every endpoint, including GET /tasks/:id,
    // answers an unauthenticated request with 401 AUTH_REQUIRED. This helper
    // sent no Authorization header at all, so every per-task read in the
    // Lobster 401-ed and the stage could not touch a single task.
    //
    // These reads are the Lobster's OWN operations - loading the task it is
    // about to work on, and reading the policy it has to satisfy - so the
    // Lobster service credential is the right one, and it is the narrower of
    // the two. It is also what the Python half of this stage now uses
    // (agents/lib/tasks_api_auth.py), so both halves act as the same actor.
    // The read is CONDITIONAL (task `ea61dc67` AC3): the transport keeps the
    // server's validator and the last-good body, and a server-confirmed `304`
    // replays that body instead of paying for the full payload again. The
    // cache is never an offline fallback - only a confirmed `304` authorises
    // reuse of a stored body - and every other failure propagates.
    let read = crate::api_conditional::conditional_get_json(
        base_url,
        path,
        &lobster_authorization_header()?,
    )?;
    let status = read.status;
    let served_from_cache = read.served_from_cache;
    let value: Value = read.body;
    serde_json::from_value(value.get("data").cloned().unwrap_or(value)).with_context(|| {
        format!("decode API response (status {status}, served_from_cache {served_from_cache})")
    })
}

/// Build a GET request against the Tasks API that carries the bearer token.
///
/// The Tasks API is Clerk-gated: every endpoint, including the list and
/// analytics reads, answers an unauthenticated request with 401
/// AUTH_REQUIRED. A GET built with a bare `ureq::get` sends no credential
/// at all, so the read fails with a 401 that looks like an outage.
///
/// These reads are the Lobster's OWN operations, so the Lobster service
/// credential is the right one and the narrower of the two. It is also
/// what the Python half of this stage uses, so both halves act as the same
/// actor.
/// Build a GET request against the Tasks API that carries the bearer token.
///
/// Used by the LIST and analytics reads, which are not per-task reads and
/// are not part of the conditional-read contract (task `ea61dc67` AC3).
pub(crate) fn authenticated_api_get_request(url: &str) -> Result<ureq::Request> {
    Ok(ureq::get(url).set("Authorization", &lobster_authorization_header()?))
}

/// A GET that carries the bearer token, with a bounded retry for transient
/// gateway failures.
///
/// A GET is idempotent, so retrying a 502/503/504 is safe. The Tasks API
/// produces those transiently whenever its single Fly Machine is replaced —
/// `flyctl secrets set` is a restart-only Machine deployment, and the
/// production deploy workflow runs it on every deploy. See
/// `crate::api_retry` for the measured instance and the exact contract.
///
/// The structured `ApiStatusError` is preserved for the non-transient
/// failures, so callers that match on a status code or an error code keep
/// working.
pub(crate) fn authenticated_api_get_json(url: &str) -> Result<Value> {
    let authorization = lobster_authorization_header()?;
    let response = crate::api_retry::with_transient_retry(
        &format!("API GET {url} failed"),
        |err| match *err {
            ureq::Error::Status(status, response) => {
                anyhow::Error::new(api_status_error(status, response))
            }
            other => anyhow::Error::new(other),
        },
        || {
            ureq::get(url)
                .set("Authorization", &authorization)
                .call()
                .map_err(Box::new)
        },
    )?;
    Ok(response.into_json()?)
}

/// Build the `Authorization` header value for the Lobster's own reads.
///
/// The Tasks API is Clerk-gated: every endpoint, including the list and
/// analytics reads, answers an unauthenticated request with 401
/// AUTH_REQUIRED. A GET built with a bare `ureq::get` sends no credential
/// at all, so the read fails with a 401 that looks like an outage.
///
/// These reads are the Lobster's OWN operations, so the Lobster service
/// credential is the right one and the narrower of the two. It is also
/// what the Python half of this stage uses, so both halves act as the same
/// actor.
///
/// The header VALUE (rather than a built request) is what the conditional
/// transport needs: it has to add `If-None-Match` to the same request and it
/// has to know which credential scope a cached body belongs to.
pub(crate) fn lobster_authorization_header() -> Result<String> {
    let token = lobster_service_token().ok_or_else(|| {
        anyhow!(
            "FEATURE_TASK_LOBSTER_TOKEN (or TASKS_API_APPROVAL_TOKEN) is required to read the Tasks API"
        )
    })?;
    Ok(format!("Bearer {token}"))
}

/// Test-only helper: run `body` with a Tasks API credential present.
///
/// Every Tasks API read needs a bearer token, so a test that exercises a read
/// against a mock server must provide one - otherwise the request never leaves
/// the process and the test asserts against an empty result instead of the
/// behaviour it means to check. The mock server does not inspect the header, so
/// the value is a dummy.
///
/// The previous value is restored afterwards, and the crate-level ENV_LOCK
/// serialises the whole thing against every other test that touches the
/// environment.
#[cfg(test)]
pub(crate) fn with_test_credential<T>(body: impl FnOnce() -> T) -> T {
    let _guard = crate::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let previous = std::env::var_os("FEATURE_TASK_LOBSTER_TOKEN");
    std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", "test-lobster-token");
    let result = body();
    match previous {
        Some(value) => std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", value),
        None => std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN"),
    }
    result
}

pub(crate) fn api_get_task(base_url: &str, task_id: &str) -> Result<Task> {
    api_get(base_url, &format!("/tasks/{task_id}"))
}

fn authenticated_api_patch_request(url: &str) -> ureq::Request {
    let mut request = ureq::patch(url);
    if let Ok(token) = std::env::var("TASKS_API_APPROVAL_TOKEN") {
        let token = token.trim();
        if !token.is_empty() {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
    }
    request
}

fn authenticated_api_post_request(url: &str) -> ureq::Request {
    let mut request = ureq::post(url);
    if let Ok(token) = std::env::var("TASKS_API_APPROVAL_TOKEN") {
        let token = token.trim();
        if !token.is_empty() {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
    }
    request
}

pub(crate) fn api_patch<T: for<'de> Deserialize<'de>>(
    base_url: &str,
    task_id: &str,
    payload: Value,
) -> Result<T> {
    let url = format!("{}/tasks/{task_id}", base_url.trim_end_matches('/'));
    let value: Value = handle_api_result(authenticated_api_patch_request(&url).send_json(payload))?;
    serde_json::from_value(value.get("data").cloned().unwrap_or(value))
        .context("decode API patch response")
}

/// Tasks API's hard cap on `note` length
/// (`services/tasks-api/src/routes/taskAttentionOwners.ts::normalizeNoteString`,
/// `MAX_NOTE_LENGTH`). Notes longer than this are rejected wholesale with
/// `400 INVALID_ATTENTION_OWNER_NOTE` rather than silently truncated
/// server-side, so every caller must stay under the cap before sending.
const ATTENTION_NOTE_MAX_LEN: usize = 500;

/// Length of `s` in UTF-16 code units — the unit the Tasks API's
/// `MAX_NOTE_LENGTH` check actually enforces, since JS `.length` counts
/// UTF-16 code units rather than Unicode scalar values. The two disagree for
/// anything above U+FFFF (every emoji), so measuring in `chars()` would let an
/// astral-heavy note through this guard and still be rejected server-side.
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Truncate `note` to the Tasks API's note cap on a `char` boundary, leaving
/// room for an ellipsis marker so truncated notes are visibly incomplete
/// rather than silently cut off mid-sentence. No-op when already within the
/// cap, measured in UTF-16 code units to match the server-side enforcement.
fn truncate_attention_note(note: &str) -> std::borrow::Cow<'_, str> {
    if utf16_len(note) <= ATTENTION_NOTE_MAX_LEN {
        return std::borrow::Cow::Borrowed(note);
    }
    const MARKER: &str = "…[truncated]";
    let budget = ATTENTION_NOTE_MAX_LEN.saturating_sub(utf16_len(MARKER));
    let mut truncated = String::new();
    let mut used = 0usize;
    for ch in note.chars() {
        let w = ch.len_utf16();
        if used + w > budget {
            break;
        }
        truncated.push(ch);
        used += w;
    }
    truncated.push_str(MARKER);
    std::borrow::Cow::Owned(truncated)
}

/// Reconcile the workflow-owned attention stack through the metadata-aware
/// endpoint. Unlike the legacy full-replacement PATCH, this preserves rows
/// that remain in the stack and records the authenticated actor/reason for
/// every newly created or repaired row.
///
/// `note` is truncated to the Tasks API's 500-char cap before sending —
/// callers (`verify_delivery::revoke_and_route_stale_qa_approval`,
/// `spec_check_ready::reconcile_workflow_attention`) build notes by
/// concatenating several unbounded fields (drift reason, PR labels, head
/// SHAs, AC digests) and can exceed the cap, which the API previously
/// rejected outright with `400 INVALID_ATTENTION_OWNER_NOTE` instead of
/// truncating. The cap is enforced server-side in
/// `services/tasks-api/src/routes/taskAttentionOwners.ts`.
pub(crate) fn api_reconcile_attention<T: for<'de> Deserialize<'de>>(
    base_url: &str,
    task_id: &str,
    attention_owners: Vec<String>,
    note: &str,
) -> Result<T> {
    let url = format!(
        "{}/tasks/{task_id}/attention-owners/reconcile",
        base_url.trim_end_matches('/')
    );
    let note = truncate_attention_note(note);
    let payload = json!({
        "attentionOwners": attention_owners,
        "note": note,
    });
    let value: Value = handle_api_result(authenticated_api_post_request(&url).send_json(payload))?;
    serde_json::from_value(value.get("data").cloned().unwrap_or(value))
        .context("decode attention reconciliation response")
}

/// DELETE wrapper used to revoke a structured TaskApproval row
/// (e.g. `DELETE /tasks/:id/approvals/spec` when spec drift is detected).
pub(crate) fn api_delete(base_url: &str, path: &str) -> Result<Value> {
    // Prefers the lobster's own service credential over the shared approval
    // token. AC3's invalidation pass revokes through this path, and it runs
    // as `feature_task_lobster` — which has revoke-only rights on `qa_agent`
    // and no grant rights at all. Reading only TASKS_API_APPROVAL_TOKEN would
    // make the pass depend on a token the lobster stage does not otherwise
    // carry, and would revoke under whichever actor that token names rather
    // than the one actually performing the check.
    let token = lobster_service_token().ok_or_else(|| {
        anyhow!(
            "FEATURE_TASK_LOBSTER_TOKEN (or TASKS_API_APPROVAL_TOKEN) is required to revoke structured approvals"
        )
    })?;
    let url = format!("{}{}", base_url.trim_end_matches('/'), path);
    handle_api_result(
        ureq::delete(&url)
            .set("Authorization", &format!("Bearer {token}"))
            .call(),
    )
}

/// Fulfil a pending `qa_agent` human-override request.
///
/// `POST /tasks/:id/approvals/qa_agent/override-requests/:requestId/fulfill`
/// with `{prNumber, headSha, acSectionDigest}`.
///
/// Only the `feature_task_lobster` service credential may call this route
/// (`requireQaOverrideFulfiller` in
/// `services/tasks-api/src/middleware/approvalAuth.ts`): the pins must come
/// from the workflow's own live PR fetch, immediately before this call, and
/// never from a browser. That is why this helper reads
/// `FEATURE_TASK_LOBSTER_TOKEN` directly and does NOT fall back to
/// `TASKS_API_APPROVAL_TOKEN` (actor `Quinn`), which the route refuses with
/// 403 — a fallback here would turn a clear credential error into an
/// opaque authorization failure on every pass.
pub(crate) fn api_fulfil_qa_override(
    base_url: &str,
    task_id: &str,
    request_id: &str,
    pr_number: i64,
    head_sha: &str,
    ac_section_digest: &str,
) -> Result<Value> {
    let token = std::env::var("FEATURE_TASK_LOBSTER_TOKEN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            anyhow!(
                "FEATURE_TASK_LOBSTER_TOKEN is required to seal a qa_agent human override; the fulfil route is restricted to the feature_task_lobster service identity"
            )
        })?;
    let url = format!(
        "{}/tasks/{task_id}/approvals/qa_agent/override-requests/{request_id}/fulfill",
        base_url.trim_end_matches('/')
    );
    let payload = json!({
        "prNumber": pr_number,
        "headSha": head_sha,
        "acSectionDigest": ac_section_digest,
    });
    let value: Value = handle_api_result(
        ureq::post(&url)
            .set("Authorization", &format!("Bearer {token}"))
            .send_json(payload),
    )?;
    Ok(value.get("data").cloned().unwrap_or(value))
}

/// True when `err` is the API's "this override request is no longer current"
/// conflict (`409 QA_OVERRIDE_REQUEST_STALE`).
///
/// The request id was consumed — either an Ash attestation won the race
/// (the attested grant clears the request fields) or another pass already
/// sealed this exact request. Either way the workflow must not retry the
/// id: the next pass reads the row and finds nothing left to seal.
pub(crate) fn is_qa_override_request_stale(err: &anyhow::Error) -> bool {
    err.downcast_ref::<ApiStatusError>()
        .map(|status| {
            status.status == 409 && status.code.as_deref() == Some("QA_OVERRIDE_REQUEST_STALE")
        })
        .unwrap_or(false)
}

/// Token used for the lobster's own service-identity calls (comments, the
/// `qa_agent` bootstrap gate): prefers the per-agent `FEATURE_TASK_LOBSTER_TOKEN`
/// (actor `feature_task_lobster`), falling back to the shared
/// `TASKS_API_APPROVAL_TOKEN` (actor `Quinn`) when the per-agent token isn't
/// provisioned yet.
fn lobster_service_token() -> Option<String> {
    std::env::var("FEATURE_TASK_LOBSTER_TOKEN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("TASKS_API_APPROVAL_TOKEN")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        })
}

pub(crate) fn add_comment(base_url: &str, task_id: &str, text: &str) -> Result<()> {
    let url = format!(
        "{}/tasks/{task_id}/comments",
        base_url.trim_end_matches('/')
    );
    // The comment author is now derived from the authenticated session
    // (task 0719a8e3). Body-supplied author is rejected with 403 if it
    // disagrees with the authenticated actor, so we never set it here.
    let token = lobster_service_token().ok_or_else(|| {
        anyhow!(
            "FEATURE_TASK_LOBSTER_TOKEN (or TASKS_API_APPROVAL_TOKEN) is required to post comments"
        )
    })?;
    handle_api_result(
        ureq::post(&url)
            .set("Authorization", &format!("Bearer {token}"))
            .send_json(json!({"text": text})),
    )?;
    Ok(())
}

pub(crate) fn handle_api_result(
    response: std::result::Result<ureq::Response, ureq::Error>,
) -> Result<Value> {
    match response {
        Ok(response) => Ok(response.into_json()?),
        Err(ureq::Error::Status(status, response)) => {
            Err(api_status_error(status, response)).context("API request failed")
        }
        Err(err) => Err(err).context("API request failed"),
    }
}

fn api_status_error(status: u16, response: ureq::Response) -> ApiStatusError {
    let fallback = response.status_text().to_string();
    let value = response.into_json::<Value>().ok();
    let code = value
        .as_ref()
        .and_then(|value| value.pointer("/error/code"))
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let message = value
        .as_ref()
        .and_then(|value| value.pointer("/error/message"))
        .and_then(Value::as_str)
        .unwrap_or(&fallback)
        .to_string();
    ApiStatusError {
        status,
        code,
        message,
    }
}

/// Extract the `SPEC_CHECKSUM_MISMATCH` 409 message from an API error.
/// Returns `Some(message)` only when the status is 409 AND the error
/// code is exactly `SPEC_CHECKSUM_MISMATCH` (the lobe distinguishes it
/// from the unrelated `SPEC_CHECKSUM_LOCKED` lock-out error used during
/// approval-flow guard windows).
pub(crate) fn spec_checksum_mismatch_message(err: &anyhow::Error) -> Option<String> {
    let api_err = err.downcast_ref::<ApiStatusError>()?;
    (api_err.status == 409 && api_err.code.as_deref() == Some("SPEC_CHECKSUM_MISMATCH"))
        .then(|| api_err.message.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Regression for the 2026-10-23 Task Lobster escalation: notes built by
    // concatenating drift reason + PR label + head SHA + AC digest (x2) +
    // live-PR description + next-action text (e.g.
    // `verify_delivery::revoke_and_route_stale_qa_approval`) could exceed
    // the Tasks API's 500-char cap, which the API rejects outright with
    // `400 INVALID_ATTENTION_OWNER_NOTE` rather than truncating
    // server-side.
    #[test]
    fn truncate_attention_note_is_noop_under_cap() {
        let note = "short note";
        assert_eq!(truncate_attention_note(note), note);
    }

    #[test]
    fn truncate_attention_note_is_noop_at_exact_cap() {
        let note = "a".repeat(ATTENTION_NOTE_MAX_LEN);
        let truncated = truncate_attention_note(&note);
        assert_eq!(truncated.chars().count(), ATTENTION_NOTE_MAX_LEN);
        assert_eq!(truncated, note);
    }

    #[test]
    fn truncate_attention_note_caps_oversized_note_with_marker() {
        // 615 chars: the measured length of the real
        // `revoke_and_route_stale_qa_approval` template for an
        // `EvidenceDrift::Unpinned` approval (no pinned PR#/head SHA/digest).
        let note = "x".repeat(615);
        let truncated = truncate_attention_note(&note);
        assert!(truncated.chars().count() <= ATTENTION_NOTE_MAX_LEN);
        assert!(truncated.ends_with("…[truncated]"));
    }

    #[test]
    fn truncate_attention_note_respects_char_boundaries_on_multibyte_input() {
        // Guards against panicking on a byte-index slice through a
        // multi-byte UTF-8 character; truncation must operate on `char`
        // boundaries, not byte offsets. `é` is BMP, so it is 1 UTF-16 unit.
        let note = "é".repeat(615);
        let truncated = truncate_attention_note(&note);
        assert!(utf16_len(&truncated) <= ATTENTION_NOTE_MAX_LEN);
        assert!(truncated.ends_with("…[truncated]"));
    }

    #[test]
    fn truncate_attention_note_caps_astral_input_in_utf16_units() {
        // The failure mode a `chars().count()` budget misses: astral
        // characters are 1 Unicode scalar but 2 UTF-16 code units, so an
        // emoji-dense note can measure 500 "chars" and still be 976 against
        // the server's 500-unit cap.
        let note = "🔧".repeat(500);
        let truncated = truncate_attention_note(&note);
        assert_eq!(utf16_len(&truncated), ATTENTION_NOTE_MAX_LEN);
        assert!(truncated.ends_with("…[truncated]"));
    }

    #[test]
    fn truncate_attention_note_caps_mixed_bmp_and_astral_input() {
        // Rowan's mixed case: 469 BMP + 20 astral scalars is 489 by
        // `chars().count()` but 509 against the server's cap.
        let mut note = "a".repeat(469);
        note.push_str(&"💻".repeat(20));
        assert_eq!(note.chars().count(), 489);
        let truncated = truncate_attention_note(&note);
        assert!(utf16_len(&truncated) <= ATTENTION_NOTE_MAX_LEN);
        assert!(truncated.ends_with("…[truncated]"));
    }

    // These tests mutate process-global environment variables. Cargo runs
    // unit tests in parallel, so without one shared lock the fallback test
    // can clear FEATURE_TASK_LOBSTER_TOKEN while the preference test reads it.
    //
    // The lock is crate-level (crate::ENV_LOCK) so that EVERY module that
    // touches the environment serialises against the same mutex.
    use crate::ENV_LOCK;

    #[test]
    fn extracts_api_spec_checksum_mismatch_as_blocked_message() {
        let err = Err::<(), _>(ApiStatusError {
            status: 409,
            code: Some("SPEC_CHECKSUM_MISMATCH".to_string()),
            message: "ACs modified after spec approval".to_string(),
        })
        .context("API request failed")
        .unwrap_err();

        assert_eq!(
            spec_checksum_mismatch_message(&err).as_deref(),
            Some("ACs modified after spec approval")
        );
    }

    #[test]
    fn ignores_other_api_conflicts_for_spec_checksum_handling() {
        let err = Err::<(), _>(ApiStatusError {
            status: 409,
            code: Some("SPEC_CHECKSUM_LOCKED".to_string()),
            message: "specChecksum is locked".to_string(),
        })
        .context("API request failed")
        .unwrap_err();

        assert!(spec_checksum_mismatch_message(&err).is_none());
    }

    #[test]
    fn api_patch_request_uses_tasks_api_approval_token() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os("TASKS_API_APPROVAL_TOKEN");
        std::env::set_var("TASKS_API_APPROVAL_TOKEN", "test-service-token");

        let request = authenticated_api_patch_request("http://localhost/tasks/task-1");

        match previous {
            Some(value) => std::env::set_var("TASKS_API_APPROVAL_TOKEN", value),
            None => std::env::remove_var("TASKS_API_APPROVAL_TOKEN"),
        }
        assert_eq!(
            request.header("Authorization"),
            Some("Bearer test-service-token")
        );
    }

    #[test]
    fn lobster_service_token_prefers_feature_task_lobster_token() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous_lobster = std::env::var_os("FEATURE_TASK_LOBSTER_TOKEN");
        let previous_shared = std::env::var_os("TASKS_API_APPROVAL_TOKEN");
        std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", "lobster-token");
        std::env::set_var("TASKS_API_APPROVAL_TOKEN", "shared-token");

        let token = lobster_service_token();

        match previous_lobster {
            Some(value) => std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", value),
            None => std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN"),
        }
        match previous_shared {
            Some(value) => std::env::set_var("TASKS_API_APPROVAL_TOKEN", value),
            None => std::env::remove_var("TASKS_API_APPROVAL_TOKEN"),
        }
        assert_eq!(token.as_deref(), Some("lobster-token"));
    }

    #[test]
    fn lobster_service_token_falls_back_to_shared_token() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous_lobster = std::env::var_os("FEATURE_TASK_LOBSTER_TOKEN");
        let previous_shared = std::env::var_os("TASKS_API_APPROVAL_TOKEN");
        std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN");
        std::env::set_var("TASKS_API_APPROVAL_TOKEN", "shared-token");

        let token = lobster_service_token();

        match previous_lobster {
            Some(value) => std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", value),
            None => std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN"),
        }
        match previous_shared {
            Some(value) => std::env::set_var("TASKS_API_APPROVAL_TOKEN", value),
            None => std::env::remove_var("TASKS_API_APPROVAL_TOKEN"),
        }
        assert_eq!(token.as_deref(), Some("shared-token"));
    }

    #[test]
    fn api_get_requires_a_credential() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous_lobster = std::env::var_os("FEATURE_TASK_LOBSTER_TOKEN");
        let previous_shared = std::env::var_os("TASKS_API_APPROVAL_TOKEN");
        std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN");
        std::env::remove_var("TASKS_API_APPROVAL_TOKEN");

        let err = api_get::<serde_json::Value>("http://127.0.0.1:1/api/v1", "/tasks")
            .expect_err("a missing credential must fail before any request is made");

        match previous_lobster {
            Some(value) => std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", value),
            None => std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN"),
        }
        match previous_shared {
            Some(value) => std::env::set_var("TASKS_API_APPROVAL_TOKEN", value),
            None => std::env::remove_var("TASKS_API_APPROVAL_TOKEN"),
        }
        assert!(
            err.to_string().contains("FEATURE_TASK_LOBSTER_TOKEN"),
            "the error must name the credential it needs, got: {err}"
        );
    }

    #[test]
    fn authenticated_api_get_request_carries_the_bearer_token() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous_lobster = std::env::var_os("FEATURE_TASK_LOBSTER_TOKEN");
        let previous_shared = std::env::var_os("TASKS_API_APPROVAL_TOKEN");
        std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", "lobster-token");
        std::env::remove_var("TASKS_API_APPROVAL_TOKEN");

        let request =
            authenticated_api_get_request("http://127.0.0.1:1/api/v1/tasks")
                .expect("the request must build when a credential is present");
        assert_eq!(request.header("Authorization"), Some("Bearer lobster-token"));
        let header = lobster_authorization_header()
            .expect("the header must build when a credential is present");
        assert_eq!(header, "Bearer lobster-token");

        match previous_lobster {
            Some(value) => std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", value),
            None => std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN"),
        }
        match previous_shared {
            Some(value) => std::env::set_var("TASKS_API_APPROVAL_TOKEN", value),
            None => std::env::remove_var("TASKS_API_APPROVAL_TOKEN"),
        }
    }

    #[test]
    fn authenticated_api_get_request_requires_a_credential() {
        let _env_guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous_lobster = std::env::var_os("FEATURE_TASK_LOBSTER_TOKEN");
        let previous_shared = std::env::var_os("TASKS_API_APPROVAL_TOKEN");
        std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN");
        std::env::remove_var("TASKS_API_APPROVAL_TOKEN");

        let err = authenticated_api_get_request("http://127.0.0.1:1/api/v1/tasks")
            .expect_err("a missing credential must fail before any request is made");

        match previous_lobster {
            Some(value) => std::env::set_var("FEATURE_TASK_LOBSTER_TOKEN", value),
            None => std::env::remove_var("FEATURE_TASK_LOBSTER_TOKEN"),
        }
        match previous_shared {
            Some(value) => std::env::set_var("TASKS_API_APPROVAL_TOKEN", value),
            None => std::env::remove_var("TASKS_API_APPROVAL_TOKEN"),
        }
        assert!(
            err.to_string().contains("FEATURE_TASK_LOBSTER_TOKEN"),
            "the error must name the credential it needs, got: {err}"
        );
    }
}
