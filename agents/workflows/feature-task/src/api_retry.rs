//! Bounded retry for transient Tasks API reads.
//!
//! # Why this exists
//!
//! The Tasks API is served by a single Fly Machine
//! (`sindustries-platform-production`, machine `8d9905bed43548`). A Fly
//! *secret write* — `flyctl secrets set` — is implemented as a restart-only
//! Machine deployment: the running Machine is replaced. The repo already
//! documents this (`infra/cloud/platform/platform-provision-secrets.mjs`),
//! and the PRODUCTION deploy workflow's own header
//! (`.github/workflows/deploy-production-platform.yml`):
//! "Provisioning is not a no-op: a secret write restarts the app's
//! Machines" - and the workflow writes secrets on every deploy
//! **for which provisioning is enabled**, because the step is behind the
//! `PRODUCTION_PLATFORM_PROVISION_ENABLED` gate (same file, step
//! "Provision the production platform app and its secrets").
//!
//! While the Machine is restarting, the Fly edge cannot reach it and
//! answers every request with **HTTP 502**. That is not a statement about
//! the request: it is the edge saying "the app behind me is briefly gone".
//!
//! Measured on 2026-12-30 (the Task Lobsters soft-fail, cron
//! `3c2fa067-73a6-4c2d-a23b-71c78f3418c3`):
//!
//! - Fly release **v95** was created at `18:57:31Z` — the secret write.
//! - The Machine's `updated_at` became `18:57:38Z` — the restart landed.
//! - The Lobster's 9 per-task reads and the content Lobster's discovery
//!   read all answered **502** in one burst at the end of the sweep.
//! - The next probe, about a minute later, answered normally.
//!
//! Before this module, a single such burst failed the whole sweep: 9 of 94
//! tasks reported `status code 502` and the Lobster returned `ok=false`,
//! and the content Lobster wrote a **0-byte** capture because its discovery
//! read never returned a body.
//!
//! # The contract
//!
//! - **Only idempotent reads retry.** A `GET` can be retried safely. A
//!   `POST`/`PATCH`/`DELETE` cannot: a request that failed in transit may
//!   still have been applied, so a blind retry can double-apply it. The
//!   write paths in this crate are therefore NOT wrapped.
//! - **Only gateway-class statuses retry**: 502, 503, 504. A 4xx is
//!   deterministic (a bad credential, a missing task, a conflicting state)
//!   and retrying it only wastes the budget.
//! - **429 is deliberately NOT retried.** A rate limit is a signal to slow
//!   down; retrying it from a 94-task sweep amplifies the very pressure
//!   that caused it.
//! - **The budget is bounded.** One read retries for at most
//!   [`RETRY_BUDGET_SECS`] seconds of sleeping. That covers the measured
//!   restart window with margin without letting one broken read hold the
//!   sweep for minutes.
//! - **A sustained outage fails fast.** After
//!   [`CONSECUTIVE_EXHAUSTED_LIMIT`] consecutive reads have each burned
//!   the whole budget, further reads fail immediately instead of spending
//!   another minute each. Without this, a 94-task sweep against a dead API
//!   would spend 94 × [`RETRY_BUDGET_SECS`] seconds rediscovering that the
//!   API is down.
//!
//! The Python half of the same contract lives in
//! `agents/skills/ops/tasks-api/tasks_api_client.py`
//! (`_read_with_transient_retry`), so both halves of the workflow survive
//! the same restart window.

use anyhow::Result;
use std::{
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

/// HTTP statuses that mean "the server may be there in a moment".
///
/// These are the statuses a gateway or load balancer returns when it
/// cannot reach the upstream. For the Tasks API that means the Fly edge
/// could not reach the Machine — typically because it is restarting.
pub(crate) const TRANSIENT_STATUSES: [u16; 3] = [502, 503, 504];

/// Total time a single read may spend sleeping between attempts.
pub(crate) const RETRY_BUDGET_SECS: u64 = 60;

/// Backoff between attempts. The first four steps cover a short blip
/// quickly; the last steps hold the read open long enough to ride out a
/// Machine restart (measured at 17s of 502s, bounded above by the ~100s
/// between the restart and the next successful probe).
pub(crate) const RETRY_DELAYS_SECS: [u64; 7] = [1, 2, 4, 8, 15, 15, 15];

/// How many consecutive reads may each burn the full budget before the
/// client stops retrying and fails fast.
pub(crate) const CONSECUTIVE_EXHAUSTED_LIMIT: u32 = 3;

/// Count of consecutive reads that exhausted their retry budget.
///
/// Reset by any successful read. This is a process-wide counter on
/// purpose: the Lobster sweeps many tasks in one process, and a dead API
/// should not cost a minute per task.
static CONSECUTIVE_EXHAUSTED: AtomicU32 = AtomicU32::new(0);

/// Is this failure one that a later attempt might not have?
pub(crate) fn is_transient(err: &ureq::Error) -> bool {
    match err {
        ureq::Error::Status(status, _) => TRANSIENT_STATUSES.contains(status),
        // A transport failure (connection refused/reset, DNS, timeout) says
        // nothing about whether the server is up.
        ureq::Error::Transport(_) => true,
    }
}

/// Run `op` with a bounded retry budget for transient failures.
///
/// `op` performs ONE attempt and returns the raw `ureq` result. `context`
/// is the error context used when the read finally fails, so the failure
/// keeps the same shape it had before this module existed:
///
/// ```text
/// Error: API GET /tasks/<id> failed
///
/// Caused by:
///     https://tasks-api.sindustries.co.nz/api/v1/tasks/<id>: status code 502
/// ```
///
/// `final_error` converts the last `ureq` error into the error the caller
/// wants to see. It matters because the crate has a structured
/// `ApiStatusError` (status + machine code + message) that callers match
/// on — a generic wrapper would throw that structure away.
pub(crate) fn with_transient_retry<T>(
    context: &str,
    final_error: impl Fn(Box<ureq::Error>) -> anyhow::Error,
    mut op: impl FnMut() -> std::result::Result<T, Box<ureq::Error>>,
) -> Result<T> {
    let deadline = Instant::now() + Duration::from_secs(RETRY_BUDGET_SECS);
    let mut delay_index = 0usize;

    loop {
        match op() {
            Ok(value) => {
                CONSECUTIVE_EXHAUSTED.store(0, Ordering::Relaxed);
                return Ok(value);
            }
            Err(err) => {
                if !is_transient(&err) {
                    return Err(final_error(err).context(context.to_string()));
                }

                let exhausted = CONSECUTIVE_EXHAUSTED.load(Ordering::Relaxed);
                if exhausted >= CONSECUTIVE_EXHAUSTED_LIMIT {
                    return Err(final_error(err).context(format!(
                        "{context} (the Tasks API was unreachable across {exhausted} \
                         consecutive reads, each using the full {RETRY_BUDGET_SECS}s \
                         retry budget; failing fast rather than retrying again)"
                    )));
                }

                let delay = RETRY_DELAYS_SECS[delay_index.min(RETRY_DELAYS_SECS.len() - 1)];
                delay_index += 1;

                if Instant::now() + Duration::from_secs(delay) > deadline {
                    CONSECUTIVE_EXHAUSTED.fetch_add(1, Ordering::Relaxed);
                    return Err(final_error(err).context(context.to_string()));
                }

                std::thread::sleep(Duration::from_secs(delay));
            }
        }
    }
}

/// Reset the consecutive-exhaustion counter. Exposed for tests.
#[cfg(test)]
pub(crate) fn reset_consecutive_exhausted() {
    CONSECUTIVE_EXHAUSTED.store(0, Ordering::Relaxed);
}

/// The current consecutive-exhaustion count. Exposed for tests.
#[cfg(test)]
pub(crate) fn consecutive_exhausted() -> u32 {
    CONSECUTIVE_EXHAUSTED.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `CONSECUTIVE_EXHAUSTED` is a PROCESS GLOBAL, so any test that reads or
    /// writes it must hold this lock. Without it, a parallel test's
    /// `reset_consecutive_exhausted()` wipes the value another test just
    /// stored, and the fast-fail path silently never engages.
    static COUNTER_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// A `ureq` status error with the given status.
    fn status_error(status: u16, reason: &str) -> Box<ureq::Error> {
        let response = ureq::Response::new(status, reason, "").expect("build a stub response");
        Box::new(ureq::Error::Status(status, response))
    }

    #[test]
    fn a_gateway_status_is_transient() {
        for status in TRANSIENT_STATUSES {
            let err = status_error(status, "Bad Gateway");
            assert!(
                is_transient(&err),
                "status {status} must be retryable"
            );
        }
    }

    #[test]
    fn a_client_status_is_never_transient() {
        for status in [400u16, 401, 403, 404, 409, 422, 429, 500] {
            let err = status_error(status, "Client Error");
            assert!(
                !is_transient(&err),
                "status {status} must not be retried"
            );
        }
    }

    #[test]
    fn the_budget_covers_the_measured_restart_window() {
        let total: u64 = RETRY_DELAYS_SECS.iter().sum();
        assert!(
            total >= 60,
            "the retry sleeps must cover a Machine restart, got {total}s"
        );
        assert!(
            total <= 120,
            "the retry sleeps must not hold a sweep for minutes, got {total}s"
        );
    }

    #[test]
    fn a_transient_failure_is_retried_until_it_succeeds() {
        let _guard = COUNTER_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_consecutive_exhausted();
        let attempts = AtomicU32::new(0);
        let value = with_transient_retry(
            "API GET test failed",
            |err| anyhow::Error::new(*err),
            || {
                let attempt = attempts.fetch_add(1, Ordering::Relaxed);
                if attempt < 2 {
                    Err(status_error(502, "Bad Gateway"))
                } else {
                    Ok("ok")
                }
            },
        )
        .expect("a transient failure must be retried");
        assert_eq!(value, "ok");
        assert_eq!(attempts.load(Ordering::Relaxed), 3);
        assert_eq!(consecutive_exhausted(), 0);
    }

    #[test]
    fn a_client_failure_is_not_retried() {
        let _guard = COUNTER_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_consecutive_exhausted();
        let attempts = AtomicU32::new(0);
        let result = with_transient_retry(
            "API GET test failed",
            |err| anyhow::Error::new(*err),
            || {
                attempts.fetch_add(1, Ordering::Relaxed);
                Err::<(), _>(status_error(401, "Unauthorized"))
            },
        );
        assert!(result.is_err());
        assert_eq!(
            attempts.load(Ordering::Relaxed),
            1,
            "a 401 must not be retried"
        );
    }

    #[test]
    fn the_final_error_keeps_its_structured_form() {
        reset_consecutive_exhausted();
        let result = with_transient_retry(
            "API GET test failed",
            |err| anyhow::Error::new(TestStatusError(format!("{err}"))),
            || Err::<(), _>(status_error(401, "Unauthorized")),
        );
        let message = format!("{:#}", result.unwrap_err());
        assert!(
            message.contains("API GET test failed"),
            "the context must survive: {message}"
        );
        assert!(
            message.contains("401"),
            "the structured status must survive: {message}"
        );
    }

    #[test]
    fn a_read_at_the_limit_fails_fast_after_exactly_one_probe() {
        let _guard = COUNTER_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // The limit is enforced AFTER the attempt fails, so a read at the
        // limit still probes once - that probe is what lets the client
        // notice a recovered API - and then fails fast instead of spending
        // another full retry budget.
        reset_consecutive_exhausted();
        CONSECUTIVE_EXHAUSTED.store(CONSECUTIVE_EXHAUSTED_LIMIT, Ordering::Relaxed);

        let attempts = AtomicU32::new(0);
        let started = std::time::Instant::now();
        let result = with_transient_retry(
            "API GET test failed",
            |err| anyhow::Error::new(*err),
            || {
                attempts.fetch_add(1, Ordering::Relaxed);
                Err::<(), _>(status_error(502, "Bad Gateway"))
            },
        );
        assert!(result.is_err());
        assert_eq!(
            attempts.load(Ordering::Relaxed),
            1,
            "the fast-fail must not retry"
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "the fast-fail must not burn the retry budget"
        );
        assert_eq!(
            consecutive_exhausted(),
            CONSECUTIVE_EXHAUSTED_LIMIT,
            "a failed probe at the limit must not raise the counter"
        );
    }

    #[test]
    fn the_counter_resets_after_the_limit_once_the_api_recovers() {
        let _guard = COUNTER_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // The regression this pins: if the limit were checked BEFORE the
        // attempt, no request would ever be made again and the reset would
        // be unreachable, leaving the client permanently blind to a
        // recovered API. The Python half
        // (tasks_api_client.py::_read_with_transient_retry) makes the same
        // check in the same place, and the two halves must stay identical.
        reset_consecutive_exhausted();
        CONSECUTIVE_EXHAUSTED.store(CONSECUTIVE_EXHAUSTED_LIMIT, Ordering::Relaxed);

        let value = with_transient_retry("API GET test failed", anyhow::Error::new, || {
            Ok("ok")
        });
        assert_eq!(
            value.expect("a recovered API must be detected"),
            "ok",
            "a read at the limit must still probe, and a success must reset the counter"
        );
        assert_eq!(consecutive_exhausted(), 0);
    }

    /// A stand-in for the crate's structured `ApiStatusError`.
    #[derive(Debug)]
    struct TestStatusError(String);

    impl std::fmt::Display for TestStatusError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "{}", self.0)
        }
    }

    impl std::error::Error for TestStatusError {}
}
