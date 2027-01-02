//! Spec-check, ready-checks, and code-task variant stage handlers for the
//! feature-task workflow.
//!
//! Extracted from `main.rs` (2026-W37 audit, finding A3: "Feature-task
//! `main.rs` remains a god file"). This module hosts the four
//! `open -> ready` / `ready -> doing` stage handlers (`spec_check`,
//! `ready_checks`, `code_task_tech_design_check`, `code_task_ready_checks`)
//! and the small workflow-attention reconcile cluster
//! (`workflow_attention_owner`, `ash_was_last_commenter`,
//! `managed_owner_reason_satisfied`, `reconciled_attention_owners`,
//! `reconcile_workflow_attention`, `workflow_handoff`,
//! `transition_or_block`) that they all compose.
//!
//! `pub(crate)` surface (only `main.rs` and sibling stage modules consume
//! these):
//!
//! - `spec_check` — `open -> ready` stage handler for feature tasks; runs
//!   spec-drift reconciliation, manual-block guards, and the
//!   `lobster_state::spec_failures` gate; routes the missing-spec-checksum
//!   revert-to-open path.
//! - `ready_checks` — `ready -> doing` stage handler for feature tasks;
//!   runs the tech-design approval gate, the implementer-required gate, and
//!   the implementer-doing-capacity gate.
//! - `code_task_tech_design_check` — `open -> ready` stage handler for
//!   `taskType: code` tasks; replaces the strict tech-design gate with the
//!   optional `[tech-design]` / `[tech-design-not-required]` waiver
//!   combination.
//! - `code_task_ready_checks` — `ready -> doing` stage handler for code
//!   tasks; runs the assignee + capacity gate only (the tech-design gate
//!   already ran in the prior stage).
//! - `workflow_attention_owner` — derive the workflow-owned head slot
//!   (`Quinn` for unapproved tech design or an unresolved Ash deferral,
//!   `Ash` for unverified `qa_agent`, `Tom` for unapproved `accepted`);
//!   returns `None` when the gate is satisfied.
//!   Tom is only a workflow owner at `acceptance`; a `doing` task may retain
//!   Tom only after Quinn has explicitly escalated to him and recorded the
//!   escalation marker in the task audit trail.
//! - `ash_was_last_commenter` — gate so Ash's own comments do not let a
//!   stale `Ash` head persist into the next lobster sweep.
//! - `managed_owner_reason_satisfied` — predicate for whether the head of
//!   `attention_owners` is satisfied (gates head removal in
//!   `reconciled_attention_owners`).
//! - `reconciled_attention_owners` — produce the post-reconciliation
//!   attention-owners stack by reconciling only the workflow-owned head
//!   slot.
//! - `reconcile_workflow_attention` — apply `reconciled_attention_owners`
//!   to the task via `api_patch`, idempotent on equal stacks.
//! - `workflow_handoff` — build an `ActiveWorkflowHandoff` value
//!   (`role_id`, `gate`, `reason`).
//! - `transition_or_block` — single transition-or-block helper used by all
//!   four stage handlers; writes the `[feature-task-progress-checklist]` or
//!   `[code-task-progress-checklist]` comment, runs the `api_patch` to the
//!   next status, persists the `[lobster-state]` write, and emits the
//!   `gate_failure` analytics event on block.
//!
//! Spec drift is intentionally NOT blocked here: Tom owns the ACs during
//! QA and may legitimately refine them. The spec-resync flow
//! (`block_on_spec_drift_fluid` in `brain_spec_lifecycle`) handles drift
//! tracking across stages.

use anyhow::Result;
use serde_json::{json, Value};
use std::cmp::Ordering;

use crate::task_approvals;
use crate::{
    api_client, brain_spec_lifecycle, brain_spec_reconcile, lobster_state, product_spec_parsing,
    ActiveWorkflowHandoff, Envelope, LobsterState, StageArgs, Task,
};

/// `open -> ready` stage handler for feature tasks.
///
/// Pipeline (in order):
///   1. Reconcile workflow-owned attention head.
///   2. Bootstrap the task's brain-spec layout (creates `brain/tasks/specs/`
///      tree if missing).
///   3. Block on spec drift if a re-approval is in flight.
///   4. Manual-block guard.
///   5. Move an approved chat spec into in-progress (if linked).
///   6. If already past `open`, ensure `specChecksum` is populated; revert
///      to `open` if missing.
///   7. Run `spec_failures`; transition to `ready` when empty.
pub(crate) fn spec_check(args: StageArgs) -> Result<Envelope> {
    let mut env = api_client::read_envelope()?;
    reconcile_workflow_attention(&args, &mut env)?;
    brain_spec_reconcile::bootstrap_task_spec_layout(product_spec_parsing::workspace_root(&args))?;
    if let Some(drift) =
        brain_spec_lifecycle::block_on_spec_drift_fluid(&args, env.clone(), "spec_check")?
    {
        if !drift.criteria_met {
            return Ok(drift);
        }
        // Resync succeeded — propagate fresh task/state so downstream
        // stages in the same pipeline run see the updated specChecksum.
        env = drift;
    }
    let manual_failures = brain_spec_lifecycle::manual_block_failures(&env.task);
    if !manual_failures.is_empty() {
        return brain_spec_lifecycle::block_with_manual_block(
            &args,
            env,
            "spec_check",
            manual_failures,
            "[feature-task-blocked]",
        );
    }
    // Spec lifecycle movement is independent from legacy approval/description
    // reconciliation. An authoritative structured approval must still move a
    // linked chat spec into in-progress; this helper patches only the Spec path.
    if !args.dry_run {
        env = brain_spec_reconcile::move_approved_chat_spec_if_needed(&args, env)?;
    }
    if lobster_state::is_past(&env.task, "open") {
        let failures = lobster_state::missing_spec_checksum_failures(
            &env.task,
            &args.repo,
            product_spec_parsing::workspace_root(&args),
        );
        if !failures.is_empty() {
            if !args.dry_run {
                api_client::api_patch::<Task>(
                    &args.base_url,
                    &env.task.id,
                    json!({"status": "open", "workflowHandoff": workflow_handoff("product_spec_approver", "spec", "Product spec approval is required")}),
                )?;
                env.task = api_client::api_get_task(&args.base_url, &env.task.id)?;
                let fingerprint = failures.join("\n");
                if env.lobster_state.failure_fingerprint.as_deref() != Some(&fingerprint) {
                    env.lobster_state.failure_fingerprint = Some(fingerprint);
                    api_client::add_comment(
                        &args.base_url,
                        &env.task.id,
                        &format!(
                            "[feature-task-progress-checklist]\nTask advanced past spec check without passing the gate. Reverted to `open`.\n{}",
                            failures.join("\n")
                        ),
                    )?;
                    lobster_state::write_state(
                        &args.base_url,
                        &env.task.id,
                        &env.lobster_state,
                        None,
                    )?;
                }
            }
            env.criteria_met = false;
            env.action_taken = "spec_check_reverted_to_open".to_string();
            env.failures = failures;
            return Ok(env);
        }
        env.already_past = true;
        env.criteria_met = true;
        env.action_taken = "already_past_open".to_string();
        return Ok(env);
    }
    let failures = lobster_state::spec_failures(
        &env.task,
        &args.repo,
        product_spec_parsing::workspace_root(&args),
    );
    // The legacy task-description approval mirror (mirror_task_approval_to_brain_spec_if_needed)
    // is removed as part of e2aba106 WS2: approval state is now exclusively structured TaskApproval
    // rows, and the brain spec file marker is owned by the brain-spec workflow, not the task
    // description. The auto-mirror previously rewrote the brain spec file from the task-description
    // checkbox; with the task-description checkbox gone, there is nothing to mirror from.
    transition_or_block(
        &args,
        env,
        "ready",
        "spec_check",
        failures,
        Some(workflow_handoff(
            "product_spec_approver",
            "spec",
            "Product spec approval is required",
        )),
        "[feature-task-progress-checklist]",
        "Feature task workflow moved task to `ready`.",
    )
}

/// `ready -> doing` stage handler for feature tasks.
///
/// Pipeline (in order):
///   1. Reconcile workflow-owned attention head.
///   2. Block on spec drift if a re-approval is in flight.
///   3. Manual-block guard.
///   4. Tech-design URL + structured-approval gate.
///   5. Implementer-required gate.
///   6. Implementer-doing-capacity gate.
///   7. Transition to `doing` when all gates are satisfied.
pub(crate) fn ready_checks(args: StageArgs) -> Result<Envelope> {
    let mut env = api_client::read_envelope()?;
    reconcile_workflow_attention(&args, &mut env)?;
    if let Some(drift) =
        brain_spec_lifecycle::block_on_spec_drift_fluid(&args, env.clone(), "ready_checks")?
    {
        if !drift.criteria_met {
            return Ok(drift);
        }
        env = drift;
    }
    let manual_failures = brain_spec_lifecycle::manual_block_failures(&env.task);
    if !manual_failures.is_empty() {
        return brain_spec_lifecycle::block_with_manual_block(
            &args,
            env,
            "ready_checks",
            manual_failures,
            "[feature-task-blocked]",
        );
    }
    if lobster_state::is_past(&env.task, "ready") {
        env.already_past = true;
        env.criteria_met = true;
        env.action_taken = "already_past_ready".to_string();
        return Ok(env);
    }
    let mut failures = Vec::new();
    if product_spec_parsing::tech_design_url(&env.task).is_none() {
        failures.push("Missing task comment `[tech-design] <url>`.".to_string());
    }
    if !product_spec_parsing::tech_design_approved_structured(&env.task) {
        failures.push(tech_design_gate_failure(&env.task));
    }
    let implementer = lobster_state::task_implementer(&env.task);
    if implementer.is_none() {
        failures
            .push("Task must have an assignee/implementer before moving to `doing`.".to_string());
    }
    if let (Some(implementer), Ok(tasks)) = (
        implementer.as_deref(),
        lobster_state::list_all_active_tasks(&args.base_url),
    ) {
        let current_id = &env.task.id;
        let (counted, warnings) = lobster_state::resolve_delivery_state(
            |task_id| api_client::api_get_task(&args.base_url, task_id),
            &tasks,
            implementer,
            current_id,
        );
        for warning in warnings {
            eprintln!("warning: {warning}");
        }
        failures.extend(lobster_state::implementer_doing_capacity_failures(
            &counted,
            current_id,
            implementer,
        ));
    }
    let tech_design_handoff = tech_design_gate_handoff(&env.task);
    transition_or_block(
        &args,
        env,
        "doing",
        "ready_checks",
        failures,
        tech_design_handoff,
        "[feature-task-progress-checklist]",
        "Feature task workflow moved task to `doing`.",
    )
    // Note: `qa_agent` gate rows are now created by `POST /tasks` itself
    // (task d9cd8a83) as `state: pending` rows. The previous
    // `ensure_qa_agent_gate` POST-then-DELETE bootstrap is gone — see the
    // d9cd8a83 tech design for the migration story and the rollout
    // rationale.
}

// ---- Code-task stages (task f77b7a60) ----
//
// `code-task-tech-design-check` (task 3ba96b5e) and `code-task-ready-checks`
// mirror the feature-task stages for
// `taskType: code` tasks. They:
//   * Skip the spec-drift machinery entirely — code tasks have no
//     `**Spec:**` line and no `specChecksum`.
//   * Set `LobsterState.workflow` to `"code-task-workflow"` on every state
//     comment so feature and code task state stay distinguishable.
//   * Use `[code-task-*]` comment tags instead of the feature-task
//     equivalents so the comment alone names which gate is open (AC4 of
//     task 3ba96b5e).
//   * Replace the strict tech-design gate with an optional gate: either
//     `[tech-design]` + `[tech-design-approved] true`, or an explicit
//     `[tech-design-not-required] <reason>` waiver. The tech-design gate
//     runs in `code-task-tech-design-check` (open → ready); the assignee
//     + capacity gate runs in `code-task-ready-checks` (ready → doing).
//
// `verify_delivery`, `feedback_aggregate`, and `post_merge` are shared with
// feature tasks. Code tasks therefore use the same PR, AC, workstream, and
// handoff contract once they reach implementation.

/// `open -> ready` stage handler for `taskType: code` tasks.
///
/// Pipeline (in order):
///   1. Reconcile workflow-owned attention head.
///   2. Pin `LobsterState.workflow` to `code-task-workflow`.
///   3. Manual-block guard.
///   4. Tech-design gate (optional: approved design OR explicit waiver).
///   5. Transition to `ready` when satisfied.
pub(crate) fn code_task_tech_design_check(args: StageArgs) -> Result<Envelope> {
    let mut env = api_client::read_envelope()?;
    reconcile_workflow_attention(&args, &mut env)?;
    env.lobster_state.workflow = lobster_state::workflow_for_task(&env.task);
    let manual_failures = brain_spec_lifecycle::manual_block_failures(&env.task);
    if !manual_failures.is_empty() {
        return brain_spec_lifecycle::block_with_manual_block(
            &args,
            env,
            "code_task_tech_design_check",
            manual_failures,
            "[code-task-blocked]",
        );
    }
    if lobster_state::is_past(&env.task, "open") {
        env.already_past = true;
        env.criteria_met = true;
        env.action_taken = "already_past_open".to_string();
        return Ok(env);
    }
    let mut failures = Vec::new();
    // Tech design gate is optional: either an approved tech design or an
    // explicit waiver must be present. If both are present, prefer the
    // approved design (a waiver without an approved design is fine for
    // small tasks).
    let has_tech_design = product_spec_parsing::tech_design_url(&env.task).is_some();
    let has_tech_design_approved = product_spec_parsing::tech_design_approved_structured(&env.task);
    let has_waiver = product_spec_parsing::tech_design_waived(&env.task);
    if !has_tech_design && !has_waiver {
        failures.push(
            "Missing task comment `[tech-design] <url>` or `[tech-design-not-required] <reason>`."
                .to_string(),
        );
    } else if has_tech_design && !has_tech_design_approved && !has_waiver {
        failures.push(tech_design_gate_failure(&env.task));
    }
    let tech_design_handoff = tech_design_gate_handoff(&env.task);
    transition_or_block(
        &args,
        env,
        "ready",
        "code_task_tech_design_check",
        failures,
        tech_design_handoff,
        "[code-task-tech-design-checklist]",
        "Code task workflow moved task to `ready`.",
    )
}

/// Whether the implementer-doing-capacity gate applies to the current task.
///
/// The gate governs STARTING implementation work (task `e3a3f373` D1): it
/// exists to stop an implementer from opening a third concurrent
/// implementation. A task whose implementation work has already landed — a
/// delivery-marker line naming a PR — is not starting new work, so the
/// gate's question does not apply to it.
///
/// "Delivered" is decided by the crate's EXISTING marker rule
/// ([`lobster_state::is_delivered`]): one source of truth, no new GitHub
/// dependency in the gate. Merged-ness stays with `code-task-verify-delivery`,
/// the stage that already owns it — if the marker names an unmerged PR,
/// verify-delivery blocks the task with an accurate fingerprint instead of
/// the wrong capacity string (task `e3a3f373` D3).
pub(crate) fn capacity_gate_applies(task: &Task) -> bool {
    !lobster_state::is_delivered(task)
}

/// Where the implementer-doing-capacity gate reads its candidate set.
///
/// Production reads it from the Tasks API. [`CapacityGateCandidates::Recorded`]
/// is the test seam (task `e3a3f373` AC5): it hands the stage a recorded
/// candidate set — the list rows AND the per-candidate detail rows — so the
/// gate is genuinely evaluated inside the contract test.
///
/// The seam exists because the previous contract test could not fail for the
/// reason it existed to check: with an unreachable base URL the list read
/// errored, the gate block never ran, and `criteria_met` was true whatever
/// the fix did. Driving the stage with a recorded candidate set at the
/// capacity limit makes the test able to fail against the pre-fix gate.
// The `Recorded` variant is constructed only by the test target; the
// production binary never builds it, so `dead_code` would fire on it there.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum CapacityGateCandidates {
    /// Read the candidate set from the live Tasks API (production path).
    Live,
    /// A recorded candidate set (test seam).
    Recorded {
        /// The list rows the capacity gate would have read.
        tasks: Vec<Task>,
        /// The detail rows the per-candidate delivery read would have fetched.
        detail: Vec<Task>,
    },
}

/// Retire a stale `failureFingerprint` from a [`LobsterState`].
///
/// Returns `true` when a fingerprint was present and has been cleared.
///
/// `transition_or_block` clears the fingerprint only when it actually
/// transitions, so the "no transition needed" path used to leave a stale
/// blocker standing: the latest `[lobster-state]` comment kept advertising a
/// failure the stage had already decided does not apply, and the Tasks API's
/// `delivery_evidence_blocks_qa` read that fingerprint and suppressed the
/// `qa_agent` row (task `e3a3f373` AC3).
pub(crate) fn retire_stale_fingerprint(state: &mut LobsterState) -> bool {
    state.failure_fingerprint.take().is_some()
}

/// `ready -> doing` stage handler for `taskType: code` tasks.
///
/// Pipeline (in order):
///   1. Reconcile workflow-owned attention head.
///   2. Pin `LobsterState.workflow` to `code-task-workflow`.
///   3. Manual-block guard.
///   4. Implementer-required gate.
///   5. Implementer-doing-capacity gate — skipped when the current task's
///      implementation has already been delivered (task `e3a3f373` D1).
///   6. Transition to `doing` when satisfied.
pub(crate) fn code_task_ready_checks(args: StageArgs) -> Result<Envelope> {
    let env = api_client::read_envelope()?;
    code_task_ready_checks_with_envelope(args, env, CapacityGateCandidates::Live)
}

/// The `code_task_ready_checks` body, with the envelope supplied by the
/// caller instead of read from stdin.
///
/// The CLI wrapper (`code_task_ready_checks`) reads the previous stage's
/// envelope from stdin; this seam lets the contract test drive the very same
/// body with a hand-built envelope, so the stage can be exercised end to end
/// without a live Tasks API (task `e3a3f373` AC5). The behaviour of the
/// stage is identical either way — the seam only moves where the envelope
/// comes from.
///
/// `candidates` is the second seam: it says where the capacity gate reads
/// its candidate set. [`CapacityGateCandidates::Live`] is the production
/// path; the recorded variant lets the contract test drive the gate with a
/// candidate set that is genuinely at the capacity limit, so the test can
/// fail against the pre-fix gate instead of passing because the gate never
/// ran.
pub(crate) fn code_task_ready_checks_with_envelope(
    args: StageArgs,
    mut env: Envelope,
    candidates: CapacityGateCandidates,
) -> Result<Envelope> {
    reconcile_workflow_attention(&args, &mut env)?;
    env.lobster_state.workflow = lobster_state::workflow_for_task(&env.task);
    let manual_failures = brain_spec_lifecycle::manual_block_failures(&env.task);
    if !manual_failures.is_empty() {
        return brain_spec_lifecycle::block_with_manual_block(
            &args,
            env,
            "code_task_ready_checks",
            manual_failures,
            "[code-task-blocked]",
        );
    }
    if lobster_state::is_past(&env.task, "ready") {
        env.already_past = true;
        env.criteria_met = true;
        env.action_taken = "already_past_ready".to_string();
        // M2 (AC3, task `e3a3f373`): the "no transition needed" path must
        // still retire a stale failure fingerprint. `transition_or_block`
        // clears it only when it actually transitions, so a task that is
        // already past `ready` keeps advertising a blocker the stage has
        // just decided does not apply — and the Tasks API's
        // `delivery_evidence_blocks_qa` reads that fingerprint off the
        // latest `[lobster-state]` comment and suppresses the `qa_agent`
        // row. Write only when a fingerprint is actually being retired, so
        // the steady state stays silent.
        if retire_stale_fingerprint(&mut env.lobster_state) && !args.dry_run {
            if let Err(err) = lobster_state::write_state(
                &args.base_url,
                &env.task.id,
                &env.lobster_state,
                Some(
                    "Retired a stale failure fingerprint: this stage concluded that no transition was needed.",
                ),
            ) {
                if let Some(message) = api_client::spec_checksum_mismatch_message(&err) {
                    env.criteria_met = false;
                    env.action_taken = "code_task_ready_checks_blocked_spec_drift".to_string();
                    env.failures = vec![message];
                    return Ok(env);
                }
                return Err(err);
            }
        }
        return Ok(env);
    }
    let mut failures = Vec::new();
    // The tech-design gate has already moved the task to `ready` in the
    // previous stage. This stage is purely about assignee + capacity.
    let implementer = lobster_state::task_implementer(&env.task);
    if implementer.is_none() {
        failures
            .push("Task must have an assignee/implementer before moving to `doing`.".to_string());
    }
    // M1 (AC1 + AC2, task `e3a3f373`): the capacity gate is a START-work
    // gate. A task whose implementation work has already landed — a
    // delivery marker naming a PR — is not starting new implementation
    // work, so the gate's question does not apply to it. Evaluating it
    // anyway strands the task behind a gate that guards a transition it no
    // longer needs: `code-task-verify-delivery` is gated on this stage's
    // `criteriaMet`, so a delivered task can never be verified or closed
    // while the gate fails. The counted set for OTHER tasks is untouched.
    if capacity_gate_applies(&env.task) {
        if let Some(implementer) = implementer.as_deref() {
            let current_id = &env.task.id;
            let (counted, warnings) = match &candidates {
                CapacityGateCandidates::Live => {
                    // A failing list read leaves the gate silent, exactly as
                    // before the seam was introduced: the gate fails open on
                    // a transport error. The seam must not change that.
                    match lobster_state::list_all_active_tasks(&args.base_url) {
                        Ok(tasks) => lobster_state::resolve_delivery_state(
                            |task_id| api_client::api_get_task(&args.base_url, task_id),
                            &tasks,
                            implementer,
                            current_id,
                        ),
                        Err(_) => (Vec::new(), Vec::new()),
                    }
                }
                CapacityGateCandidates::Recorded { tasks, detail } => {
                    lobster_state::resolve_delivery_state(
                        |task_id| {
                            detail
                                .iter()
                                .find(|row| row.id == task_id)
                                .cloned()
                                .ok_or_else(|| {
                                    anyhow::anyhow!("no recorded detail row for {task_id}")
                                })
                        },
                        tasks,
                        implementer,
                        current_id,
                    )
                }
            };
            for warning in warnings {
                eprintln!("warning: {warning}");
            }
            failures.extend(lobster_state::implementer_doing_capacity_failures(
                &counted,
                current_id,
                implementer,
            ));
        }
    }
    transition_or_block(
        &args,
        env,
        "doing",
        "code_task_ready_checks",
        failures,
        None,
        "[code-task-progress-checklist]",
        "Code task workflow moved task to `doing`.",
    )
}

/// `acceptance → done` stage handler — moved to `feedback_aggregate.rs`
/// in PR-B (W37 A3 main.rs carve). Imported here as
/// `crate::feedback_aggregate::feedback_aggregate`.
///
/// `feedback_aggregate` review-failure helper — moved to
/// `feedback_aggregate.rs` in PR-B. Imported here as
/// `crate::feedback_aggregate::feedback_review_failure`.
///
/// Cross-stage structured-approval predicates — moved to
/// `task_approvals.rs` in PR-D (W37 A3 main.rs carve). Imported here as
/// `crate::task_approvals::{task_approval_granted,
/// spec_check_should_skip_legacy_mutation, accepted_structured,
/// accepted_structured_failures, qa_agent_verified}`. The legacy
/// approval-marker + acceptance-criteria cross-check tests stay in
/// `main.rs::mod tests` and reference the new module via
/// `crate::task_approvals::*` paths per the W36 carve convention.
///
/// Git-worktree cleanup cluster (`parse_git_worktree_porcelain`,
/// `task_id_prefix`, `select_matching_task_worktrees`,
/// `remove_worktrees_best_effort`, `cleanup_task_worktree_for_task`,
/// `format_worktree_cleanup_summary`, the `WorktreeEntry` /
/// `WorktreeCleanupOutcome` / `WorktreeCleanupResult` types and the
/// `TASK_ID_PREFIX_LEN` constant) — moved to `git_worktree.rs` in
/// PR-H (W37 A3 main.rs carve). Imported here as
/// `crate::git_worktree::{cleanup_task_worktree_for_task,
/// format_worktree_cleanup_summary, WorktreeEntry,
/// WorktreeCleanupOutcome, WorktreeCleanupResult, ...}`. The
/// post-merge test (`run_post_merge_worktree_cleanup`) consumes the
/// helpers via `crate::git_worktree::*` paths per the W37 carve
/// convention.
/// True when the `qa_agent` gate is open for ordinary reasons: delivery is
/// complete, QA has not verified it, and none of the genuine-handoff or
/// evidence-failure arms in `workflow_attention_owner` apply. This is the
/// exact condition under which that function resolves to no explicit owner
/// (task `fb9a7a3e`, Tom 2026-11-16) and the queue's gate-owner fallback is
/// the correct actionable signal instead. Exposed separately so
/// `reconciled_attention_owners` can also clear a *different* stale managed
/// head (e.g. a leftover `Quinn` row) in this state, not just skip writing
/// a new `Ash` row.
fn ash_qa_gate_open_without_escalation(task: &Task) -> bool {
    !product_spec_parsing::implementer_pr_urls(task).is_empty()
        && !task_approvals::qa_agent_verified(task)
        && !task_approvals::qa_agent_deferred(task)
        && !task_approvals::qa_agent_deferred_capability_extension_complete(task)
        && !latest_lobster_delivery_failure(task)
        && !task_approvals::qa_agent_blocked_after_latest_delivery(task)
}

pub(crate) fn workflow_attention_owner(task: &Task) -> Option<String> {
    match task.status.as_str() {
        "ready"
            if !product_spec_parsing::tech_design_approved_structured(task)
                && !product_spec_parsing::tech_design_waived(task) =>
        {
            if product_spec_parsing::tech_design_approval_revoked(task) {
                // A revoked approval is a design the reviewer cannot grant:
                // the implementer owes a FRESH design, so Quinn must not hold
                // the head (task `3870f532`). Resolving to `None` would not
                // clear her row -- the removal branch needs a positive
                // predicate and none holds for a `ready` task with a
                // revoked row -- so the delivery owner owns the head and
                // the persisted note names the fresh design owed.
                task.assignee.clone()
            } else if product_spec_parsing::tech_design_url(task).is_none() {
                // The gate INPUT is missing: there is no `[tech-design] <url>`
                // comment and no `[tech-design-not-required]` waiver, so the
                // `tech_design` gate is outstanding only because nobody has
                // produced a design to certify. The approver cannot approve
                // a design that does not exist, so routing to the approver
                // pages the wrong actor -- and pages her again on every
                // sweep, because the gate stays outstanding until the input
                // arrives (task `221d02ad`: four identical re-adds).
                //
                // The actor who owes the input is the delivery owner, so the
                // head goes there instead. This mirrors the revoked-approval
                // arm above: a gate the reviewer cannot act on is owned by
                // the actor who owes it.
                task.assignee.clone()
            } else {
                Some("Quinn".to_string())
            }
        }
        "doing"
            if !product_spec_parsing::implementer_pr_urls(task).is_empty()
                && task_approvals::qa_agent_deferred(task)
                && !task_approvals::qa_agent_deferred_waiting_on_capability_extension(task)
                && !task_approvals::qa_agent_deferred_capability_extension_complete(task) =>
        {
            Some("Quinn".to_string())
        }
        "doing"
            if !product_spec_parsing::implementer_pr_urls(task).is_empty()
                && latest_lobster_delivery_failure(task) =>
        {
            // Lobster owns the delivery-evidence gate, but a failed checklist
            // is still normal delivery work for the assignee. Keep Ash
            // dormant without turning the checklist into an explicit
            // attention-owner escalation; the assignee queue already makes
            // this task actionable.
            None
        }
        "doing"
            if !product_spec_parsing::implementer_pr_urls(task).is_empty()
                && task_approvals::qa_agent_deferred_capability_extension_complete(task) =>
        {
            Some("Ash".to_string())
        }
        "doing"
            if !product_spec_parsing::implementer_pr_urls(task).is_empty()
                && task_approvals::qa_agent_blocked_after_latest_delivery(task) =>
        {
            // Ordinary evidence failures belong to the delivery owner. A
            // blocked QA verdict is not an OpenClaw capability handoff and
            // must not fall through to Ash/Quinn/Tom escalation.
            //
            // Task `dbce028f`: this arm only fires for a verifier's
            // evidence verdict. The lobster's generic QA-gate prompt (same
            // tag, different author) is a prompt to the QA gate owner and
            // falls through to the Ash arm below instead of re-paging the
            // delivery assignee on every sweep.
            task.assignee.clone()
        }
        "doing" if ash_qa_gate_open_without_escalation(task) && !ash_was_last_commenter(task) => {
            // The QA gate is open and nobody has verified the delivery, but
            // this is ordinary workflow progression, not a genuine blocker
            // or cross-role handoff: nobody was ever stuck, so there is
            // nothing to hand off. Ash is the gate owner for `qa_agent`, and
            // the queue's gate-owner fallback already surfaces this task to
            // her the moment the gate opens (`agent_task_queue.py`: "the
            // exact current outstanding workflow-gate owner is actionable"
            // when `attentionOwners` is empty). Writing an explicit `Ash`
            // row here duplicates that fallback for no behavioural gain and
            // re-pages her on every sweep, exactly the pattern the
            // `qa_agent_verified` arm below already avoids (task
            // `1e8a430a`, decision D3). Task `fb9a7a3e` (Tom, 2026-11-16):
            // resolve to `None` and let the gate-owner fallback do the
            // work, consistent with D3.
            None
        }
        "doing"
            if !product_spec_parsing::implementer_pr_urls(task).is_empty()
                && task_approvals::qa_agent_verified(task) =>
        {
            // A QA-verified delivery has no outstanding blocker. What remains
            // is ordinary delivery work for the assignee — driving the
            // `doing → acceptance` transition — which the assignee queue
            // already surfaces. Explicit attention rows are reserved for
            // genuine blockers and cross-role handoffs (`docs/systems/tasks.md`,
            // "Task ownership planes"), so the verified path resolves to no
            // explicit row instead of re-paging the delivery assignee on
            // every sweep (task `1e8a430a`, decision D3).
            None
        }
        "acceptance" if !task_approvals::accepted_structured(task) => Some("Tom".to_string()),
        _ => None,
    }
}

/// Retained as a small audit helper for existing routing tests. The reconciler
/// now routes explicit `[qa-agent-blocked]` verdicts by verdict type rather
/// than relying on comment adjacency.
pub(crate) fn ash_was_last_commenter(task: &Task) -> bool {
    task.comments
        .last()
        .and_then(|comment| comment.author.as_deref())
        .is_some_and(|author| author.trim().eq_ignore_ascii_case("Ash"))
}

/// True when the latest Lobster state still reports an unresolved delivery
/// checklist. This prevents a pre-verification sweep from routing the normal
/// `qa_agent` gate to Ash merely because an `[implementer-prs]` marker exists.
/// A later successful Lobster state clears the condition; a later delivery
/// marker after a failed state keeps Ash dormant until that delivery is checked.
fn latest_lobster_delivery_failure(task: &Task) -> bool {
    let Some((state_index, state_text)) =
        task.comments
            .iter()
            .enumerate()
            .rev()
            .find_map(|(index, comment)| {
                let text = comment
                    .text
                    .as_deref()
                    .or(comment.body.as_deref())
                    .unwrap_or_default();
                text.starts_with("[lobster-state]").then_some((index, text))
            })
    else {
        return false;
    };

    let Some(json_text) = state_text
        .split_once("```json")
        .and_then(|(_, rest)| rest.split_once("```").map(|(json, _)| json.trim()))
    else {
        return false;
    };
    let Ok(state) = serde_json::from_str::<Value>(json_text) else {
        return false;
    };
    let state_has_failure = state
        .get("failureFingerprint")
        .and_then(Value::as_str)
        .is_some_and(|failure| !failure.trim().is_empty());
    if !state_has_failure {
        return false;
    }

    // A delivery marker posted after a failed state represents a fresh
    // handoff that still needs this Lobster run's evidence check.
    if task.comments.iter().skip(state_index + 1).any(|comment| {
        let text = comment
            .text
            .as_deref()
            .or(comment.body.as_deref())
            .unwrap_or_default();
        text.lines().any(|line| {
            let line = line.trim_start();
            line.starts_with("[implementer-prs]") || line.starts_with("[rowan-prs]")
        })
    }) {
        return true;
    }

    task.comments[..=state_index]
        .iter()
        .rev()
        .find_map(|comment| {
            let text = comment
                .text
                .as_deref()
                .or(comment.body.as_deref())
                .unwrap_or_default();
            let has = |tag: &str| text.lines().any(|line| line.trim_start().starts_with(tag));
            if has("[qa-agent-blocked]") || has("[qa-agent-deferred]") {
                Some(false)
            } else if has("[feature-task-progress-checklist]")
                || has("[code-task-progress-checklist]")
                || has("[feature-task-blocked]")
                || has("[code-task-blocked]")
            {
                Some(true)
            } else {
                None
            }
        })
        .unwrap_or(false)
}

pub(crate) fn managed_owner_reason_satisfied(task: &Task, owner: &str) -> bool {
    match owner {
        // Removal is gated on this owner's *own* structured closeout landing,
        // not on the status happening to be one where their named gate is
        // inert. The status-mismatch clauses used to return true on a `doing`
        // task for all three managed owners simultaneously, which let a single
        // sweep drain a multi-entry array across multiple stage calls.
        // `workflow_attention_owner` already handles replacement of a stale
        // Quinn/Ash/Tom head in any other state via the `Some(desired)` arm.
        //
        // Both disjuncts below are additionally scoped to the *only* status
        // under which `workflow_attention_owner` would ever have assigned
        // Quinn for that specific reason (`ready` for the tech-design gate,
        // `doing` for the capability-extension handoff). Without that status
        // guard, `tech_design_approved_structured`/`tech_design_waived` are
        // historical facts that stay true forever once a task's tech design
        // is approved -- so on a `doing` task they silently satisfied (and
        // therefore stripped) *any* Quinn row at position 0, including a
        // genuine, unrelated, reason-bearing Quinn escalation added while the
        // task sat in `doing` (task `5cb4a8fe`: Rowan's "Quinn must decide
        // which Vercel project owns the two hostnames" row was dropped by the
        // very next Task Lobsters cron sweep, twice, on 2026-11-11 and
        // 2026-11-12/13, because tech design had been approved back on
        // 2026-10-07 and never stopped being true).
        "Quinn" => {
            (task.status == "doing"
                && task_approvals::qa_agent_deferred_waiting_on_capability_extension(task))
                || (task.status == "ready"
                    && (product_spec_parsing::tech_design_approved_structured(task)
                        || product_spec_parsing::tech_design_waived(task)))
        }
        "Ash" => task_approvals::qa_agent_verified(task),
        // Tom owns the accepted gate only once the task reaches acceptance.
        // During `doing`, an authenticated Quinn -> Tom attention row is
        // preserved by `enforce_tom_acceptance_only`; Tom is never added
        // automatically.
        "Tom" => task.status == "acceptance" && task_approvals::accepted_structured(task),
        _ => false,
    }
}

// ---- AC2 (task `8399197b`): a cleared gate-owner row needs a NEW trigger ----
//
// `POST /tasks/:id/attention-owners/reconcile` DELETEs a row it removes
// (`tx.taskAttentionOwner.delete`), so a cleared row leaves no tombstone in
// `attention_owner_details`: the comment trail is the only surviving
// evidence. Two comment forms record a row's lifecycle:
//
//   * the API's own audit, written in the same transaction as the insert:
//     `Attention owner "<owner>" added at position <n> by <actor>: <note>`;
//   * the clearing agent's own record of the clear:
//     `[attention-owner-unblock] <owner> held attention position <n> ...`.
//
// A re-add therefore requires a NEW trigger: a still-missing-input
// checklist posted after that lifecycle comment.

/// The owner named in the API's add audit, if the comment is one.
fn attention_row_audit_owner(text: &str) -> Option<&str> {
    let rest = text.trim_start().strip_prefix("Attention owner \"")?;
    let end = rest.find('"')?;
    Some(&rest[..end])
}

/// Does this comment name `owner` as a whole word?
fn comment_names_owner(text: &str, owner: &str) -> bool {
    text.split(|character: char| !character.is_alphanumeric() && character != '_')
        .any(|word| word.eq_ignore_ascii_case(owner))
}

/// Is this comment a lifecycle record for a row belonging to `owner`?
fn is_attention_row_lifecycle_comment(text: &str, owner: &str) -> bool {
    if let Some(audited) = attention_row_audit_owner(text) {
        return audited.eq_ignore_ascii_case(owner);
    }
    text.trim_start().starts_with("[attention-owner-unblock]") && comment_names_owner(text, owner)
}

/// Is this comment a still-missing-input checklist?
///
/// The gate's missing-input form is "Missing task comment `[tech-design]
/// <url>`." -- a checklist that names an input the task still lacks. A
/// delivery-pending checklist ("Delivery evidence is incomplete.") carries
/// no such line and must not re-arm a gate row.
fn is_still_missing_input_checklist(text: &str) -> bool {
    text.trim_start()
        .starts_with("[feature-task-progress-checklist]")
        && text.contains("Missing task comment `[tech-design")
}

/// Order two comments by index: timestamps decide when both carry one,
/// otherwise the comment list order decides (the API returns comments oldest
/// first). Same rule as the QA-marker comparison.
fn compare_comment_indexes(task: &Task, left: usize, right: usize) -> Ordering {
    let left_at = task.comments[left].created_at.as_deref();
    let right_at = task.comments[right].created_at.as_deref();
    match (left_at, right_at) {
        (Some(left_at), Some(right_at)) => {
            let ordering = task_approvals::compare_timestamps(left_at, right_at);
            if ordering == Ordering::Equal {
                left.cmp(&right)
            } else {
                ordering
            }
        }
        _ => left.cmp(&right),
    }
}

/// The index of the newest comment matching `predicate`.
fn latest_matching_comment_index(task: &Task, predicate: impl Fn(&str) -> bool) -> Option<usize> {
    task.comments
        .iter()
        .enumerate()
        .filter(|(_, comment)| predicate(lobster_state::comment_text(comment)))
        .map(|(index, _)| index)
        .max_by(|left, right| compare_comment_indexes(task, *left, *right))
}

/// Is `owner` a gate owner rather than the delivery owner?
///
/// AC2 covers GATE-owner rows: the approver of an outstanding gate. The
/// delivery owner is routed by AC3 instead, and that routing is not gated on
/// a trigger -- an input that is still missing is a reason to route the
/// actor who owes it, on every sweep.
fn is_gate_owner(task: &Task, owner: &str) -> bool {
    matches!(owner, "Quinn" | "Ash" | "Tom")
        && !task
            .assignee
            .as_deref()
            .is_some_and(|assignee| assignee.eq_ignore_ascii_case(owner))
}

/// May a gate-owner row for `owner` be created on this sweep?
///
/// A row an agent cleared must not come back with the same note on the next
/// sweep: that is a scheduled re-page, not a routing signal (task
/// `221d02ad`, where Quinn's cleared `tech_design` row was re-added four
/// times with an identical note). A re-add requires a NEW trigger -- a
/// still-missing-input checklist posted after the row's last lifecycle
/// comment. Without one the workflow leaves the stack empty and the derived
/// gate fallback routes the task.
fn gate_owner_row_creation_is_triggered(task: &Task, owner: &str) -> bool {
    let Some(lifecycle) =
        latest_matching_comment_index(task, |text| is_attention_row_lifecycle_comment(text, owner))
    else {
        // No row for this owner was ever created or cleared: this is a first
        // routing, not a re-add.
        return true;
    };
    let Some(checklist) = latest_matching_comment_index(task, is_still_missing_input_checklist)
    else {
        // The row was cleared and nothing has been said about what is still
        // missing since: re-adding it would page the owner again with no new
        // information.
        return false;
    };
    compare_comment_indexes(task, checklist, lifecycle) == Ordering::Greater
}

/// Reconcile only the workflow-owned head slot. Tail entries (including
/// duplicate names) are copied byte-for-byte; when an unrelated head is
/// present the managed owner is prepended rather than overwriting it.
///
/// The baseline `acceptance -> accepted` gate is a special case: when there
/// is no existing attention stack, `workflow_attention_owner` resolving to
/// Tom here means only "Tom's normal sign-off is outstanding" -- a state
/// already surfaced by the derived `workflowGates` fallback documented in
/// `docs/systems/tasks.md` ("acceptance -> accepted"). Writing an explicit
/// `attentionOwners = ["Tom"]` row for that baseline case duplicates the
/// signal and pages Tom for a state the system already treats as his normal
/// next action. A non-empty stack still gets Tom inserted/advanced
/// normally -- that case means a stale or unrelated owner is sitting at
/// acceptance and genuinely needs correcting to Tom.
///
/// The baseline suppression covers *both* ways a stack can be non-empty:
///
/// * An empty stack (the insert branch) was already suppressed -- the
///   baseline row is simply never written.
/// * A stack headed by a managed owner -- `Ash`, `Quinn`, or the delivery
///   assignee -- used to take the replace branch, which rewrote the head as
///   `Tom`. That reintroduced exactly the duplicate row the empty-stack
///   suppression exists to prevent, and it fired on nearly every real
///   `doing -> acceptance` transition, because the head at that point is
///   normally still the QA owner or the delivery assignee. The managed owner
///   is now *removed* instead, matching the empty-stack outcome.
///
/// The two remaining cases are deliberately untouched:
///
/// * A head the workflow does not manage (a stale unrelated name) is still
///   corrected to Tom -- that is a genuine stale-owner correction.
/// * A head that already *is* Tom is left alone. It is either a genuine
///   reason-bearing escalation or a row this workflow wrote before the
///   replace branch was fixed; both need the note on the row to tell them
///   apart, and destroying a genuine escalation would strand a task whose
///   pending-approval row cannot surface it.
pub(crate) fn reconciled_attention_owners(task: &Task) -> Vec<String> {
    let mut owners = task.attention_owners.clone();
    if let Some(desired) = workflow_attention_owner(task) {
        if owners
            .first()
            .is_some_and(|owner| owner.eq_ignore_ascii_case(&desired))
        {
            enforce_tom_acceptance_only(task, &mut owners);
            return owners;
        }
        // A gate-owner row an agent cleared must not come back with the same
        // note on the next sweep (AC2, task `8399197b`). The delivery owner is
        // NOT gated here: an input that is still missing is a reason to route
        // the actor who owes it on every sweep (AC3).
        let gate_row_blocked =
            is_gate_owner(task, &desired) && !gate_owner_row_creation_is_triggered(task, &desired);
        if owners
            .first()
            .is_some_and(|owner| is_managed_attention_owner(task, owner))
        {
            if is_baseline_tom_acceptance_gate(task, &desired) {
                // Remove the managed owner rather than rewriting it as "Tom":
                // at the baseline acceptance gate the explicit row is the
                // duplicate, and the derived `workflowGates` fallback already
                // routes Tom.
                owners.remove(0);
            } else if gate_row_blocked {
                // The head stays as it is: a cleared gate-owner row comes back
                // only when a NEW trigger arrives.
            } else {
                owners[0] = desired.to_string();
            }
        } else if (!owners.is_empty() || !is_baseline_tom_acceptance_gate(task, &desired))
            && !gate_row_blocked
        {
            owners.insert(0, desired.to_string());
        }
        // An unresolved deferred QA verdict is an OpenClaw handoff to Quinn.
        // Once the original task is dependency-blocked on a capability
        // extension, `workflow_attention_owner` returns None and the managed
        // Quinn slot is removed instead of being re-added on every sweep.
    } else if owners.first().is_some_and(|owner| {
        managed_owner_reason_satisfied(task, owner)
            || automated_delivery_checklist_slot(task, owner)
            || (is_managed_attention_owner(task, owner) && ash_qa_gate_open_without_escalation(task))
    }) {
        // The third disjunct covers task `fb9a7a3e`: once the ordinary
        // `qa_agent` gate is open with no genuine blocker, any stale managed
        // head left over from an earlier stage (most commonly a `Quinn` row
        // whose own reason is already satisfied by a different check) is
        // cleared rather than stranded. The gate-owner fallback, not an
        // explicit row, is the correct signal here -- same outcome as the
        // baseline Tom-acceptance-gate removal above, generalised to Ash's
        // baseline `doing` gate.
        owners.remove(0);
    }
    enforce_tom_acceptance_only(task, &mut owners);
    if task.status == "ready" && product_spec_parsing::tech_design_approval_revoked(task) {
        if let Some(delivery_owner) = task.assignee.as_deref() {
            dedupe_owner(&mut owners, delivery_owner);
        }
    }
    owners
}

/// De-duplicate one managed owner (case-insensitive, first occurrence wins).
///
/// Replacing a stale Quinn head with the delivery owner can collide with an
/// existing delivery-owner tail. Remove only that collision: unrelated tail
/// slots are copied byte-for-byte by contract, including repeated names.
fn dedupe_owner(owners: &mut Vec<String>, target: &str) {
    let mut seen = false;
    owners.retain(|owner| {
        if !owner.eq_ignore_ascii_case(target) {
            true
        } else if seen {
            false
        } else {
            seen = true;
            true
        }
    });
}

/// Older sweeps represented an ordinary delivery checklist as a Rowan
/// attention row. Remove that row when it is recognisably workflow-generated,
/// but preserve a genuine Rowan escalation with a different task-specific
/// reason.
fn automated_delivery_checklist_slot(task: &Task, owner: &str) -> bool {
    let Some(assignee) = task.assignee.as_deref() else {
        return false;
    };
    if !owner.eq_ignore_ascii_case(assignee) {
        return false;
    }
    let expected_note = workflow_attention_reason(task, owner);
    task.attention_owner_details.iter().any(|detail| {
        detail.owner.eq_ignore_ascii_case(owner)
            && detail
                .note
                .as_deref()
                .is_some_and(|note| note == expected_note)
    })
}

/// True when the only reason `workflow_attention_owner` resolved to Tom is
/// the baseline, unescalated `acceptance -> accepted` gate (see
/// `reconciled_attention_owners`). Any other managed owner, or an acceptance
/// task whose stack is already non-empty, is unaffected.
fn is_baseline_tom_acceptance_gate(task: &Task, desired: &str) -> bool {
    task.status == "acceptance" && desired.eq_ignore_ascii_case("Tom")
}

/// True when the head of the attention stack is a slot the workflow itself
/// manages: the delivery assignee, or one of the named agent roles (`Quinn`,
/// `Ash`). The workflow may replace such a head with the owner it wants to
/// route to -- or, at the baseline acceptance gate, remove it rather than
/// promote it to Tom.
///
/// A head that is *not* managed here is an unrelated owner (or Tom himself):
/// it is never overwritten, only preceded.
fn is_managed_attention_owner(task: &Task, owner: &str) -> bool {
    task.assignee
        .as_deref()
        .is_some_and(|assignee| owner.eq_ignore_ascii_case(assignee))
        || matches!(owner, "Quinn" | "Ash")
}

/// Explain why the workflow is changing the actionable attention slot. This
/// note is persisted on any automated row created or repaired by Lobster so
/// an escalation is never a silent `addedBy = null, note = null` mutation.
pub(crate) fn workflow_attention_reason(task: &Task, owner: &str) -> String {
    // A revoked tech-design approval is a different reason from a pending
    // one, and the delivery owner owes a fresh design rather than an
    // approval. The guard is narrow on purpose: only a `ready` task whose
    // tech-design row is revoked, and only the delivery owner. Every other
    // note (including the delivery-evidence note below, whose string
    // `automated_delivery_checklist_slot` matches on) is untouched.
    if task.status == "ready"
        && product_spec_parsing::tech_design_approval_revoked(task)
        && task
            .assignee
            .as_deref()
            .is_some_and(|assignee| owner.eq_ignore_ascii_case(assignee))
    {
        return "The tech design approval was revoked; the implementer owes a fresh tech design before delivery can proceed."
            .to_string();
    }
    // A `ready` task whose design-gate INPUT is missing owes that input to
    // the delivery owner. The note must name the specific input that is
    // still missing rather than the generic delivery-evidence note, so a
    // reader of the attention row can tell WHICH input is owed (task
    // `221d02ad`).
    if task.status == "ready"
        && !product_spec_parsing::tech_design_approved_structured(task)
        && !product_spec_parsing::tech_design_waived(task)
        && product_spec_parsing::tech_design_url(task).is_none()
        && task
            .assignee
            .as_deref()
            .is_some_and(|assignee| owner.eq_ignore_ascii_case(assignee))
    {
        return "No tech design is posted: the delivery owner owes a `[tech-design] <url>` comment or a `[tech-design-not-required]` waiver before the design gate can be reviewed."
            .to_string();
    }
    match owner.to_ascii_lowercase().as_str() {
        "quinn" if task.status == "ready" => {
            "Tech design approval is required before delivery can proceed.".to_string()
        }
        "quinn" => {
            "QA verification was deferred and requires workflow capability resolution.".to_string()
        }
        "ash" => "QA verification is required for the delivered implementation.".to_string(),
        "tom" => "Final acceptance approval is required.".to_string(),
        "rowan" => {
            // Task `dbce028f`: this note is written only when a verifier's
            // evidence verdict routed the task back to the delivery owner.
            // The lobster's generic QA-gate prompt no longer reaches this
            // branch, so the note stays true whenever it is written. The
            // string itself is unchanged: `automated_delivery_checklist_slot`
            // matches it against rows already persisted with it.
            "The delivery owner must address the outstanding workflow evidence before QA can act."
                .to_string()
        }
        _ => format!("Workflow reconciliation requires attention from {owner}."),
    }
}

fn attention_owner_metadata_complete(task: &Task, desired: &[String]) -> bool {
    desired.iter().all(|owner| {
        task.attention_owner_details.iter().any(|detail| {
            detail.owner.eq_ignore_ascii_case(owner)
                && detail
                    .added_by
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
                && detail
                    .note
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
        })
    })
}

/// Tom is only a workflow owner at `acceptance` for the structured `accepted`
/// gate. During implementation, preserve Tom only when the current terminal
/// row was written through the reason-bearing API by authenticated Quinn (or
/// Tom directly). Legacy comments never authorize routing. A valid escalation
/// collapses to the sole terminal owner; otherwise stale Tom rows and dormant
/// Quinn tails are removed.
fn enforce_tom_acceptance_only(task: &Task, owners: &mut Vec<String>) {
    if task.status != "doing" {
        return;
    }
    if has_structured_quinn_tom_escalation(task) {
        owners.clear();
        owners.push("Tom".to_string());
        return;
    }
    owners.retain(|owner| !owner.eq_ignore_ascii_case("Tom"));
    let mut seen_quinn = false;
    owners.retain(|owner| {
        if !owner.eq_ignore_ascii_case("Quinn") {
            return true;
        }
        if !seen_quinn {
            seen_quinn = true;
            return true;
        }
        false
    });
    if let Some(quinn_index) = owners
        .iter()
        .position(|owner| owner.eq_ignore_ascii_case("Quinn"))
    {
        if quinn_index > 0 {
            owners.remove(quinn_index);
        }
    }
}

fn has_structured_quinn_tom_escalation(task: &Task) -> bool {
    if !task
        .attention_owners
        .first()
        .is_some_and(|owner| owner.eq_ignore_ascii_case("Tom"))
    {
        return false;
    }
    task.attention_owner_details.first().is_some_and(|detail| {
        detail.owner.eq_ignore_ascii_case("Tom")
            && detail.added_by.as_deref().is_some_and(|actor| {
                actor.trim().eq_ignore_ascii_case("Quinn")
                    || actor.trim().eq_ignore_ascii_case("Tom")
            })
            && detail
                .note
                .as_deref()
                .is_some_and(|note| !note.trim().is_empty())
    })
}

/// The attention stack to write after the lobster revokes a stale `qa_agent`
/// grant and routes the task back to its assignee.
///
/// The Tasks API enforces that a `doing` task carrying Tom must make him the
/// *sole* terminal owner (`attentionOwnerPolicyFailure` in
/// `services/tasks-api/src/routes/taskAttentionOwners.ts`, rule B). The revoke
/// path used to build `assignee + existing tail` unconditionally, so a task
/// already escalated Tom-sole (`['Tom']`) produced `['Rowan', 'Tom']` — Tom at
/// position 1, stack length 2 — and every task-lobsters tick 409'd with
/// `TOM_NOT_ACTIONABLE`. The revoke is deterministic, so the failure repeated
/// indefinitely instead of degrading and the affected tasks stayed stuck in
/// `doing`.
///
/// The stack collapses to the assignee rather than reshaping to Tom-sole. Two
/// reasons, both load-bearing:
///
/// 1. A terminal Tom escalation is authorised against a stated premise —
///    agent-side gates all green, explicitly including `qa_agent`. This
///    function runs precisely because that grant no longer matches its PR's
///    live head and AC-section digest, so the revocation falsifies the very
///    premise the escalation was written under. Keeping Tom paged would page
///    him for a gate whose supporting evidence was just invalidated, and would
///    keep re-paging on every tick.
/// 2. Tom-sole is only server-valid while the reconcile runs under a
///    Quinn-scoped credential (rule A permits a Tom write only for
///    `quinn`/`tom`). Dropping Tom removes that undocumented coupling
///    entirely, making the fix correct by construction rather than by
///    coincidence — token rotation cannot reintroduce it.
///
/// This is deliberately *not* `enforce_tom_acceptance_only`. That helper is
/// correct for a routine sweep reconciling a still-valid stack; but
/// `has_structured_quinn_tom_escalation` is true on exactly the tasks this
/// path sees, so reusing it would collapse to `['Tom']` — server-valid, but
/// the semantic inversion above. Both rules live in this module so the
/// terminal-stack invariant is written once rather than re-derived per call
/// site, and the test below pins the server's own expression so the two
/// cannot drift apart silently.
///
/// Off `doing` the server does not police Tom at all, so the client's job is
/// to leave those stacks alone rather than start rewriting stacks nothing
/// enforces.
///
/// Pure: no I/O, no API call, no env reads.
pub(crate) fn attention_stack_after_qa_revocation(task: &Task, assignee: &str) -> Vec<String> {
    let drop_terminal_tom = task.status == "doing";
    let mut desired = vec![assignee.to_string()];
    for existing in &task.attention_owners {
        if drop_terminal_tom && existing.trim().eq_ignore_ascii_case("Tom") {
            continue;
        }
        if !desired.iter().any(|slot| slot.eq_ignore_ascii_case(existing)) {
            desired.push(existing.clone());
        }
    }
    desired
}

pub(crate) fn reconcile_workflow_attention(args: &StageArgs, env: &mut Envelope) -> Result<()> {
    let desired = reconciled_attention_owners(&env.task);
    let metadata_needs_repair = !attention_owner_metadata_complete(&env.task, &desired);
    if desired == env.task.attention_owners && !metadata_needs_repair {
        return Ok(());
    }
    if args.dry_run {
        env.task.attention_owners = desired;
        return Ok(());
    }
    let owner_for_reason = workflow_attention_owner(&env.task)
        .or_else(|| desired.first().cloned())
        .unwrap_or_else(|| "workflow".to_string());
    api_client::api_reconcile_attention::<Task>(
        &args.base_url,
        &env.task.id,
        desired,
        &workflow_attention_reason(&env.task, &owner_for_reason),
    )?;
    env.task = api_client::api_get_task(&args.base_url, &env.task.id)?;
    Ok(())
}

fn latest_lobster_state_has_openclaw_needed(task: &Task) -> bool {
    task.comments
        .iter()
        .rev()
        .find_map(|comment| {
            let text = comment
                .text
                .as_deref()
                .or(comment.body.as_deref())
                .unwrap_or_default();
            text.starts_with("[lobster-state]")
                .then(|| text.contains("\"openclawNeeded\": true"))
        })
        .unwrap_or(false)
}

pub(crate) fn workflow_handoff(role_id: &str, gate: &str, reason: &str) -> ActiveWorkflowHandoff {
    ActiveWorkflowHandoff {
        role_id: role_id.to_string(),
        gate: Some(gate.to_string()),
        reason: Some(reason.to_string()),
    }
}

/// The `tech_design` gate failure text for a task whose structured approval
/// row is not `approved`.
///
/// A revoked approval is a design the reviewer CANNOT grant: the implementer
/// owes a FRESH design. The gate must therefore not collapse `revoked` into
/// "missing or not approved" — that text reads as "Quinn has an approval to
/// give" and points the next actor at a review that cannot happen
/// (task `14d96fa1`).
pub(crate) fn tech_design_gate_failure(task: &Task) -> String {
    if product_spec_parsing::tech_design_approval_revoked(task) {
        let owner = lobster_state::task_implementer(task)
            .unwrap_or_else(|| "the delivery owner".to_string());
        return format!(
            "Structured `tech_design` approval was revoked; a fresh tech design is owed by the delivery owner ({owner})."
        );
    }
    "Structured `tech_design` approval is missing or not approved.".to_string()
}

/// The `tech_design_approver` handoff for the tech-design gate, or `None`
/// when the design was revoked.
///
/// On a revoked design there is nothing for the reviewer to approve, so the
/// gate must NOT hand the transition to the `tech_design_approver` role
/// (Quinn). `None` also clears any previously persisted handoff through the
/// existing `{"workflowHandoff": null}` patch path (task `14d96fa1`).
pub(crate) fn tech_design_gate_handoff(task: &Task) -> Option<ActiveWorkflowHandoff> {
    if product_spec_parsing::tech_design_approval_revoked(task) {
        return None;
    }
    Some(workflow_handoff(
        "tech_design_approver",
        "tech_design",
        "Tech design approval is required",
    ))
}

/// `comment_tag` is the bracket tag written on the progress-checklist
/// comment when failures are present (e.g. `[feature-task-progress-checklist]`
/// or `[code-task-progress-checklist]`). `move_message` is the human prose
/// prepended to the `[lobster-state]` write when the task transitions.
#[allow(clippy::too_many_arguments)]
pub(crate) fn transition_or_block(
    args: &StageArgs,
    mut env: Envelope,
    next_status: &str,
    action: &str,
    failures: Vec<String>,
    handoff_on_block: Option<ActiveWorkflowHandoff>,
    comment_tag: &str,
    move_message: &str,
) -> Result<Envelope> {
    env.failures = failures.clone();
    env.criteria_met = failures.is_empty();
    if failures.is_empty() {
        // A successful retry must retire the previous blocker fingerprint;
        // otherwise the acceptance state carries stale failure diagnostics
        // and a later sweep can appear blocked even though the gate passed.
        env.lobster_state.failure_fingerprint = None;
        env.lobster_state.openclaw_needed = false;
        env.lobster_state.openclaw_done = false;
        env.action_taken = if args.dry_run {
            format!("would_move_to_{next_status}")
        } else {
            format!("moved_to_{next_status}")
        };
        if !args.dry_run {
            let mut patch = json!({"status": next_status, "workflowHandoff": Value::Null});
            if next_status == "ready" {
                patch["specChecksum"] =
                    Value::String(product_spec_parsing::spec_checksum(&env.task));
            }
            if let Err(err) = api_client::api_patch::<Task>(&args.base_url, &env.task.id, patch) {
                if let Some(message) = api_client::spec_checksum_mismatch_message(&err) {
                    env.criteria_met = false;
                    env.action_taken = format!("{action}_blocked_spec_drift");
                    env.failures = vec![message];
                    return Ok(env);
                }
                return Err(err);
            }
            env.task = api_client::api_get_task(&args.base_url, &env.task.id)?;
            reconcile_workflow_attention(args, &mut env)?;
            if let Err(err) = lobster_state::write_state(
                &args.base_url,
                &env.task.id,
                &env.lobster_state,
                Some(move_message),
            ) {
                if let Some(message) = api_client::spec_checksum_mismatch_message(&err) {
                    env.criteria_met = false;
                    env.action_taken = format!("{action}_blocked_spec_drift");
                    env.failures = vec![message];
                    return Ok(env);
                }
                return Err(err);
            }
        }
    } else {
        env.action_taken = format!("{action}_blocked");
        let fingerprint = failures.join("\n");
        let fingerprint_changed =
            env.lobster_state.failure_fingerprint.as_deref() != Some(&fingerprint);
        let openclaw_state_changed = env.lobster_state.openclaw_needed
            && !latest_lobster_state_has_openclaw_needed(&env.task);
        if !args.dry_run {
            api_client::api_patch::<Task>(
                &args.base_url,
                &env.task.id,
                json!({"workflowHandoff": handoff_on_block}),
            )?;
            env.task = api_client::api_get_task(&args.base_url, &env.task.id)?;
        }
        if !args.dry_run && (fingerprint_changed || openclaw_state_changed) {
            env.lobster_state.failure_fingerprint = Some(fingerprint);
            let comment_tag = if env.lobster_state.openclaw_needed {
                format!("[openclaw-needed]\n{comment_tag}")
            } else {
                comment_tag.to_string()
            };
            if let Err(err) = api_client::add_comment(
                &args.base_url,
                &env.task.id,
                &format!("{comment_tag}\n{}", failures.join("\n")),
            ) {
                if let Some(message) = api_client::spec_checksum_mismatch_message(&err) {
                    env.action_taken = format!("{action}_blocked_spec_drift");
                    env.failures = vec![message];
                    return Ok(env);
                }
                return Err(err);
            }
            if let Err(err) =
                lobster_state::write_state(&args.base_url, &env.task.id, &env.lobster_state, None)
            {
                if let Some(message) = api_client::spec_checksum_mismatch_message(&err) {
                    env.action_taken = format!("{action}_blocked_spec_drift");
                    env.failures = vec![message];
                    return Ok(env);
                }
                return Err(err);
            }
        }
        // Best-effort analytics emission (AC2): every gate failure emits
        // a single `gate_failure` event with capacity/quality classification.
        // Never block the workflow on analytics POST failures.
        crate::analytics::emit_gate_failure_events(args, &env.task, action, &env.failures);
    }
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Task;

    use crate::{TaskApproval, TaskComment};
    use std::fs;
    use tempfile::tempdir;

    fn task_with_status(status: &str) -> Task {
        Task {
            id: "00000000-0000-0000-0000-000000000001".to_string(),
            title: "test".to_string(),
            status: status.to_string(),
            ..Default::default()
        }
    }

    // ---- capacity gate on an already-delivered task (task e3a3f373) ----

    fn task_with_delivery_marker() -> Task {
        Task {
            comments: vec![crate::TaskComment {
                text: Some(
                    "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1303"
                        .to_string(),
                ),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    #[test]
    fn delivered_task_is_not_blocked_by_capacity_gate() {
        // AC1: the capacity gate is a start-work gate. A task whose
        // implementation already landed is not starting new work, so the
        // gate must not apply to it.
        assert!(!capacity_gate_applies(&task_with_delivery_marker()));
        // An undelivered task keeps the gate.
        assert!(capacity_gate_applies(&Task::default()));
        // A marker with no PR URL is an intent, not a delivery.
        let marker_only = Task {
            comments: vec![crate::TaskComment {
                text: Some("[implementer-prs] implementation started".to_string()),
                ..Default::default()
            }],
            ..Default::default()
        };
        assert!(capacity_gate_applies(&marker_only));
    }

    #[test]
    fn stale_fingerprint_is_retired_when_no_transition_is_needed() {
        // AC3: the no-transition path must clear the fingerprint so the
        // latest `[lobster-state]` no longer suppresses the `qa_agent` row.
        let mut state = LobsterState {
            failure_fingerprint: Some(
                "Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2).".to_string(),
            ),
            ..LobsterState::default()
        };
        assert!(retire_stale_fingerprint(&mut state));
        assert!(state.failure_fingerprint.is_none());
        // Nothing to retire -> no state write is due (the steady state stays
        // silent).
        assert!(!retire_stale_fingerprint(&mut state));
    }

    #[test]
    fn workflow_attention_owner_returns_none_for_unrelated_status() {
        assert!(workflow_attention_owner(&task_with_status("open")).is_none());
        assert!(workflow_attention_owner(&task_with_status("done")).is_none());
    }

    #[test]
    fn ash_was_last_commenter_matches_case_insensitive_ash() {
        let mut task = task_with_status("doing");
        task.comments = vec![crate::TaskComment {
            author: Some("ash".to_string()),
            ..Default::default()
        }];
        assert!(ash_was_last_commenter(&task));
        let mut task = task_with_status("doing");
        task.comments = vec![crate::TaskComment {
            author: Some("ASH".to_string()),
            ..Default::default()
        }];
        assert!(ash_was_last_commenter(&task));
        let mut task = task_with_status("doing");
        task.comments = vec![crate::TaskComment {
            author: Some("Rowan".to_string()),
            ..Default::default()
        }];
        assert!(!ash_was_last_commenter(&task));
        let task = task_with_status("doing");
        assert!(!ash_was_last_commenter(&task));
    }

    #[test]
    fn managed_owner_reason_satisfied_quinn_requires_approved_tech_design() {
        let task = task_with_status("ready");
        assert!(!managed_owner_reason_satisfied(&task, "Quinn"));
    }

    #[test]
    fn managed_owner_reason_satisfied_quinn_tech_design_check_is_scoped_to_ready() {
        // Regression for task `5cb4a8fe`: a `doing` task whose tech design was
        // approved long ago (a permanent historical fact) must NOT satisfy an
        // unrelated Quinn row added later for a completely different reason
        // (e.g. "decide which Vercel project owns these hostnames"). Before
        // this fix, `tech_design_approved_structured` alone made this true on
        // every `doing` task forever after approval, so the Task Lobsters cron
        // sweep silently stripped any Quinn escalation on the very next tick.
        let mut task = task_with_status("doing");
        task.approvals = vec![TaskApproval {
            approval_type: "tech_design".to_string(),
            state: "approved".to_string(),
            ..Default::default()
        }];
        assert!(product_spec_parsing::tech_design_approved_structured(&task));
        assert!(!managed_owner_reason_satisfied(&task, "Quinn"));
    }

    #[test]
    fn managed_owner_reason_satisfied_quinn_capability_extension_check_is_scoped_to_doing() {
        // Mirror of the above for the other disjunct: the capability-extension
        // handoff only ever applies on a `doing` task, so it must not satisfy
        // (and thereby strip) a Quinn row on any other status even if the
        // dependency/deferral shape happens to match.
        let mut task = task_with_status("ready");
        task.dependency_blocked = true;
        task.approvals = vec![TaskApproval {
            approval_type: "qa_agent".to_string(),
            state: "approved".to_string(),
            note: Some("deferred: capability gap".to_string()),
            ..Default::default()
        }];
        assert!(!managed_owner_reason_satisfied(&task, "Quinn"));
    }

    #[test]
    fn reconciled_attention_owners_preserves_an_unrelated_quinn_escalation_on_a_doing_task_with_approved_tech_design(
    ) {
        // End-to-end regression for task `5cb4a8fe`: a `doing` task with tech
        // design approved and no implementer PRs (so `workflow_attention_owner`
        // resolves to `None`) must still keep a genuine Quinn row at position 0
        // instead of silently draining it on the next sweep.
        let mut task = task_with_status("doing");
        task.assignee = Some("Rowan".to_string());
        task.attention_owners = vec!["Quinn".to_string()];
        task.attention_owner_details = vec![crate::TaskAttentionOwner {
            owner: "Quinn".to_string(),
            added_by: Some("Rowan".to_string()),
            note: Some("Quinn must decide which Vercel project owns the two stable frontend hostnames".to_string()),
        }];
        task.approvals = vec![TaskApproval {
            approval_type: "tech_design".to_string(),
            state: "approved".to_string(),
            ..Default::default()
        }];
        assert_eq!(reconciled_attention_owners(&task), vec!["Quinn".to_string()]);
    }

    #[test]
    fn managed_owner_reason_satisfied_unknown_owner_is_never_satisfied() {
        let task = task_with_status("ready");
        assert!(!managed_owner_reason_satisfied(&task, "Nobody"));
    }

    #[test]
    fn workflow_attention_reason_is_specific_to_the_managed_owner() {
        let ready = task_with_status("ready");
        assert_eq!(
            workflow_attention_reason(&ready, "Quinn"),
            "Tech design approval is required before delivery can proceed."
        );
        let doing = task_with_status("doing");
        assert_eq!(
            workflow_attention_reason(&doing, "Quinn"),
            "QA verification was deferred and requires workflow capability resolution."
        );
        assert_eq!(
            workflow_attention_reason(&doing, "Ash"),
            "QA verification is required for the delivered implementation."
        );
    }

    #[test]
    fn workflow_metadata_repair_is_needed_for_legacy_rows() {
        let mut task = task_with_status("doing");
        task.attention_owners = vec!["Quinn".to_string()];
        assert!(!attention_owner_metadata_complete(
            &task,
            &task.attention_owners
        ));
        task.attention_owner_details = vec![crate::TaskAttentionOwner {
            owner: "Quinn".to_string(),
            added_by: Some("Rowan".to_string()),
            note: Some("QA is deferred".to_string()),
        }];
        assert!(attention_owner_metadata_complete(
            &task,
            &task.attention_owners
        ));
    }

    #[test]
    fn reconciled_attention_owners_copies_stack_when_workflow_owner_absent() {
        let mut task = task_with_status("open");
        task.attention_owners = vec!["Rowan".to_string()];
        assert_eq!(reconciled_attention_owners(&task), vec!["Rowan"]);
    }
// ---- AC2 (task `8399197b`): a cleared gate-owner row needs a NEW trigger ----

    /// A `ready` task whose tech design IS posted and whose `tech_design`
    /// approval is still pending: the approver (Quinn) owns the gate, so the
    /// gate owner is the approver rather than the delivery owner.
    fn gate_owner_task() -> Task {
        let mut task = routing_task("ready", &[]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some("[tech-design] https://example.com/design.md".to_string()),
            created_at: Some("2026-12-29T04:52:00.000Z".to_string()),
            ..Default::default()
        });
        task.approvals = vec![TaskApproval {
            approval_type: "tech_design".to_string(),
            state: "pending".to_string(),
            ..Default::default()
        }];
        task
    }

    /// The `221d02ad` trail: the API's add audit, the still-missing-input
    /// checklist, and the clearing agent's own record of the clear.
    fn cleared_gate_owner_trail() -> Vec<TaskComment> {
        vec![
            TaskComment {
                author: Some("Quinn".to_string()),
                text: Some(
                    "Attention owner \"Quinn\" added at position 0 by Quinn: Tech design approval is required before delivery can proceed."
                        .to_string(),
                ),
                created_at: Some("2026-12-29T04:52:41.849Z".to_string()),
                ..Default::default()
            },
            TaskComment {
                author: Some("feature_task_lobster".to_string()),
                text: Some(
                    "[feature-task-progress-checklist]\nMissing task comment `[tech-design] <url>`.\nStructured `tech_design` approval is missing or not approved."
                        .to_string(),
                ),
                created_at: Some("2026-12-29T04:52:45.827Z".to_string()),
                ..Default::default()
            },
            TaskComment {
                author: Some("Quinn".to_string()),
                text: Some(
                    "[attention-owner-unblock] Quinn held attention position 0 on this task with the reason 'Tech design approval is required before delivery can proceed.' Live check this pass: there is NO tech design to approve."
                        .to_string(),
                ),
                created_at: Some("2026-12-29T05:21:46.540Z".to_string()),
                ..Default::default()
            },
        ]
    }

    #[test]
    fn a_cleared_gate_owner_row_is_not_re_added_without_a_new_trigger() {
        // Task `221d02ad`: Quinn cleared the `tech_design` row herself and the
        // next sweep re-created it with the IDENTICAL note (four times). A
        // re-add requires a NEW trigger, so the cleared row stays cleared and
        // the derived gate fallback routes the task instead.
        let mut task = gate_owner_task();
        task.comments.extend(cleared_gate_owner_trail());
        assert_eq!(workflow_attention_owner(&task), Some("Quinn".to_string()));
        assert_eq!(reconciled_attention_owners(&task), Vec::<String>::new());
    }

    #[test]
    fn a_cleared_gate_owner_row_returns_after_a_new_still_missing_input_checklist() {
        // The other half of the rule: a still-missing-input checklist posted
        // AFTER the clear is a new trigger, so the row may come back.
        let mut task = gate_owner_task();
        task.comments.extend(cleared_gate_owner_trail());
        task.comments.push(TaskComment {
            author: Some("feature_task_lobster".to_string()),
            text: Some(
                "[feature-task-progress-checklist]\nMissing task comment `[tech-design] <url>`."
                    .to_string(),
            ),
            created_at: Some("2026-12-29T06:00:00.000Z".to_string()),
            ..Default::default()
        });
        assert_eq!(
            reconciled_attention_owners(&task),
            vec!["Quinn".to_string()]
        );
    }

    #[test]
    fn the_first_gate_owner_row_is_created_without_a_prior_lifecycle_comment() {
        // Nothing was ever created or cleared for this owner, so this is a
        // first routing and not a re-add: the row is created.
        let task = gate_owner_task();
        assert_eq!(
            reconciled_attention_owners(&task),
            vec!["Quinn".to_string()]
        );
    }

    fn approval_row(kind: &str, state: &str) -> crate::TaskApproval {
        crate::TaskApproval {
            approval_type: kind.into(),
            state: state.into(),
            ..Default::default()
        }
    }

    fn routing_task(status: &str, owner: &[&str]) -> Task {
        Task {
            id: "task-1".to_string(),
            status: status.to_string(),
            assignee: Some("Rowan".to_string()),
            attention_owners: owner.iter().map(|value| (*value).to_string()).collect(),
            ..Task::default()
        }
    }

    // --- AC1-AC4: a revoked tech_design approval must not keep Quinn at the
    // attention head of a `ready` task (task 3870f532) ---

    /// A `ready` task whose structured `tech_design` approval row is
    /// `revoked`: the reviewer cannot grant that design again, so a fresh
    /// one is owed by the delivery owner.
    fn revoked_tech_design_task() -> Task {
        let mut task = routing_task("ready", &[]);
        task.approvals = vec![approval_row("tech_design", "revoked")];
        task
    }

    #[test]
    fn tech_design_approval_state_reports_the_row_state() {
        // AC1: the resolver reads the row STATE, not a derived boolean.
        let mut task = routing_task("ready", &[]);
        task.approvals = vec![approval_row("tech_design", "pending")];
        assert_eq!(
            product_spec_parsing::tech_design_approval_state(&task),
            Some("pending")
        );
        assert!(!product_spec_parsing::tech_design_approval_revoked(&task));

        task.approvals = vec![approval_row("tech_design", "revoked")];
        assert_eq!(
            product_spec_parsing::tech_design_approval_state(&task),
            Some("revoked")
        );
        assert!(product_spec_parsing::tech_design_approval_revoked(&task));

        task.approvals = vec![approval_row("tech_design", "approved")];
        assert_eq!(
            product_spec_parsing::tech_design_approval_state(&task),
            Some("approved")
        );
        assert!(!product_spec_parsing::tech_design_approval_revoked(&task));

        let mut other_type = routing_task("ready", &[]);
        other_type.approvals = vec![approval_row("qa_agent", "approved")];
        assert_eq!(
            product_spec_parsing::tech_design_approval_state(&other_type),
            None
        );
        assert!(!product_spec_parsing::tech_design_approval_revoked(
            &other_type
        ));
    }

    #[test]
    fn revoked_tech_design_resolves_to_the_delivery_owner_not_quinn() {
        // AC2: the head is the delivery owner, never Quinn.
        let task = revoked_tech_design_task();
        assert_eq!(
            workflow_attention_owner(&task),
            Some("Rowan".to_string())
        );
    }

    #[test]
    fn revoked_tech_design_note_names_the_fresh_design() {
        // AC2: the persisted note names the fresh design the implementer
        // owes, not "Tech design approval is required before delivery can
        // proceed."
        let task = revoked_tech_design_task();
        assert_eq!(
            workflow_attention_reason(&task, "Rowan"),
            "The tech design approval was revoked; the implementer owes a fresh tech design before delivery can proceed."
        );
    }

    #[test]
    fn revoked_tech_design_never_yields_quinn_and_pending_still_does() {
        // AC3: the fix and the preserved behaviour, asserted together.
        let revoked = revoked_tech_design_task();
        assert_ne!(
            workflow_attention_owner(&revoked),
            Some("Quinn".to_string())
        );

        let mut pending = routing_task("ready", &[]);
        pending.approvals = vec![approval_row("tech_design", "pending")];
        // The approver owns the gate only once there is a design to certify:
        // a posted `[tech-design]` comment is the gate's input.
        pending.comments = vec![crate::TaskComment {
            text: Some(
                "[tech-design] https://github.com/Stoffer-Industries/sindustries/blob/main/docs/specs/task-8399197b-tech-design.md"
                    .to_string(),
            ),
            ..Default::default()
        }];
        assert_eq!(
            workflow_attention_owner(&pending),
            Some("Quinn".to_string())
        );
        assert_eq!(
            workflow_attention_reason(&pending, "Quinn"),
            "Tech design approval is required before delivery can proceed."
        );
    }

    // --- AC1-AC4: a cleared gate-owner row must not be re-added when the
    // design-gate INPUT is missing (task 221d02ad) ---

    #[test]
    fn a_cleared_gate_owner_row_is_not_readded_when_the_design_input_is_missing() {
        // AC4: the `221d02ad` sequence -- outstanding gate, no input, agent
        // clear, next sweep. The approver's row must not come back with an
        // identical note on the next sweep.
        let mut task = routing_task("ready", &[]);
        task.approvals = vec![approval_row("tech_design", "pending")];
        // The agent cleared the approver's slot: the stack is empty.
        task.attention_owners = vec![];
        task.attention_owner_details = vec![];
        assert!(product_spec_parsing::tech_design_url(&task).is_none());
        assert!(!product_spec_parsing::tech_design_waived(&task));

        let reconciled = reconciled_attention_owners(&task);
        assert!(
            !reconciled
                .iter()
                .any(|owner| owner.eq_ignore_ascii_case("Quinn")),
            "the approver must not be re-paged: {reconciled:?}"
        );
        // AC3: the actor who owes the input is routed instead.
        assert_eq!(reconciled, vec!["Rowan".to_string()]);
        // AC2: the note names the specific input that is still missing.
        let note = workflow_attention_reason(&task, "Rowan");
        assert!(note.contains("tech design"), "{note}");
        assert!(note.contains("[tech-design]"), "{note}");
    }

    #[test]
    fn the_gate_owner_is_still_routed_once_a_design_is_posted() {
        // Negative control for the conditional above: with the gate input in
        // place the approver still owns the gate.
        let mut task = routing_task("ready", &[]);
        task.approvals = vec![approval_row("tech_design", "pending")];
        task.comments = vec![crate::TaskComment {
            text: Some(
                "[tech-design] https://github.com/Stoffer-Industries/sindustries/blob/main/docs/specs/task-8399197b-tech-design.md"
                    .to_string(),
            ),
            ..Default::default()
        }];
        assert_eq!(
            workflow_attention_owner(&task),
            Some("Quinn".to_string())
        );
        assert_eq!(
            reconciled_attention_owners(&task),
            vec!["Quinn".to_string()]
        );
    }

    // --- AC1-AC2: the tech-design gate must not blame the reviewer for a
    // revoked design (task 14d96fa1) ---

    #[test]
    fn revoked_tech_design_gate_failure_names_the_delivery_owner() {
        // AC1: the failure text distinguishes `revoked` from missing/pending
        // and names the implementer (a fresh design is owed), not the
        // reviewer.
        let task = revoked_tech_design_task();
        let failure = tech_design_gate_failure(&task);
        assert!(failure.contains("revoked"), "{failure}");
        assert!(failure.contains("fresh tech design"), "{failure}");
        assert!(failure.contains("Rowan"), "{failure}");
        assert!(!failure.contains("missing or not approved"), "{failure}");
    }

    #[test]
    fn revoked_tech_design_gate_handoff_is_none_while_pending_keeps_quinn() {
        // AC1: a revoked design hands the gate to NOBODY — the reviewer has
        // no approval left to give.
        let revoked = revoked_tech_design_task();
        assert!(tech_design_gate_handoff(&revoked).is_none());

        // Negative control: the pending gate keeps today's text and today's
        // `tech_design_approver` handoff.
        let mut pending = routing_task("ready", &[]);
        pending.approvals = vec![approval_row("tech_design", "pending")];
        let handoff = tech_design_gate_handoff(&pending).expect("pending keeps the handoff");
        assert_eq!(handoff.role_id, "tech_design_approver");
        assert_eq!(handoff.gate.as_deref(), Some("tech_design"));
        assert_eq!(
            tech_design_gate_failure(&pending),
            "Structured `tech_design` approval is missing or not approved."
        );

        // A task with no approval row at all is unchanged too.
        let missing = routing_task("ready", &[]);
        assert!(tech_design_gate_handoff(&missing).is_some());
        assert_eq!(
            tech_design_gate_failure(&missing),
            "Structured `tech_design` approval is missing or not approved."
        );
    }

    #[test]
    fn reconciled_attention_owners_does_not_duplicate_the_delivery_owner() {
        // AC4: no duplicate managed row for the same owner.
        let mut task = revoked_tech_design_task();
        task.attention_owners = vec!["Quinn".to_string(), "Rowan".to_string()];
        assert_eq!(reconciled_attention_owners(&task), vec!["Rowan"]);

        let mut already = revoked_tech_design_task();
        already.attention_owners = vec!["Rowan".to_string()];
        assert_eq!(reconciled_attention_owners(&already), vec!["Rowan"]);
    }

    // ---- task 34ea46d4 (AC4): the routing row survives a later generic
    // QA-gate prompt, and a prompt on its own never reaches the delivery
    // assignee ----

    /// The live marker sequence of task `0e7a467f`: the delivery handoff,
    /// Ash's per-AC verdict, then the lobster's generic gate prompt posted on
    /// a later sweep.
    fn qa_gate_prompt_task(markers: Vec<(&str, &str, &str)>) -> Task {
        Task {
            id: "34ea46d4-e5cf-476c-9b2a-644989c40022".to_string(),
            title: "QA-gate prompt precedence fixture".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            approvals: vec![approval_row("qa_agent", "pending")],
            comments: markers
                .into_iter()
                .map(|(created_at, author, text)| crate::TaskComment {
                    author: Some(author.to_string()),
                    text: Some(text.to_string()),
                    created_at: Some(created_at.to_string()),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    /// AC4: the delivery assignee keeps the head when a generic gate prompt
    /// arrives after a verifier's verdict, and a task carrying only a generic
    /// prompt never routes to the delivery assignee.
    #[test]
    fn a_later_qa_gate_prompt_does_not_drop_the_delivery_assignee() {
        let verdict_then_prompt = qa_gate_prompt_task(vec![
            (
                "2026-12-25T16:14:36.000Z",
                "Rowan",
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1318",
            ),
            (
                "2026-12-25T17:20:02.511Z",
                "Ash",
                "[qa-agent-blocked] AC3 evidence is not supported by the diff.",
            ),
            (
                "2026-12-25T18:55:42.363Z",
                "feature_task_lobster",
                "[qa-agent-blocked] Structured `qa_agent` approval is missing or not approved.",
            ),
        ]);
        assert_eq!(
            reconciled_attention_owners(&verdict_then_prompt),
            vec!["Rowan"],
            "a later gate prompt must not drop the delivery assignee"
        );

        let prompt_only = qa_gate_prompt_task(vec![
            (
                "2026-12-25T16:14:36.000Z",
                "Rowan",
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1318",
            ),
            (
                "2026-12-25T18:55:42.363Z",
                "feature_task_lobster",
                "[qa-agent-blocked] Structured `qa_agent` approval is missing or not approved.",
            ),
        ]);
        assert!(
            reconciled_attention_owners(&prompt_only).is_empty(),
            "a generic gate prompt on its own must never route to the delivery assignee"
        );
    }

    // --- AC1-AC4: attention_stack_after_qa_revocation (task 7ae48b33) ---

    #[test]
    fn qa_revocation_drops_a_terminal_tom_escalation_instead_of_displacing_it() {
        // The regression this task exists for: the old inline build produced
        // ['Rowan', 'Tom'], which the Tasks API rejects with
        // TOM_NOT_ACTIONABLE on every task-lobsters tick.
        let task = routing_task("doing", &["Tom"]);
        assert_eq!(
            attention_stack_after_qa_revocation(&task, "Rowan"),
            vec!["Rowan"]
        );
    }

    #[test]
    fn qa_revocation_never_emits_tom_below_position_zero_or_beside_an_owner() {
        // AC1's invariant stated directly, so the shape is pinned for every
        // input rather than only the one that happened to fail in production.
        for status in ["doing", "acceptance", "ready", "open"] {
            for owners in [
                vec!["Tom"],
                vec!["Quinn", "Tom"],
                vec!["Ash", "Tom"],
                vec!["Tom", "Ash"],
                vec!["Rowan", "Tom", "Ash"],
                vec!["tom"],
            ] {
                let mut task = routing_task(status, &owners);
                // `routing_task` borrows; rebuild so the non-'static strs live
                // long enough to build the Vec.
                task.attention_owners = owners.iter().map(|o| (*o).to_string()).collect();
                let stack = attention_stack_after_qa_revocation(&task, "Rowan");
                if status != "doing" {
                    continue;
                }
                let tom_positions: Vec<usize> = stack
                    .iter()
                    .enumerate()
                    .filter(|(_, owner)| owner.eq_ignore_ascii_case("Tom"))
                    .map(|(index, _)| index)
                    .collect();
                assert!(
                    tom_positions.is_empty(),
                    "status={status} owners={owners:?} left Tom at {tom_positions:?} in {stack:?}"
                );
            }
        }
    }

    #[test]
    fn qa_revocation_leaves_a_stack_without_tom_unchanged() {
        // AC2, no-Tom half.
        let task = routing_task("doing", &["Rowan"]);
        assert_eq!(
            attention_stack_after_qa_revocation(&task, "Rowan"),
            vec!["Rowan"]
        );
    }

    #[test]
    fn qa_revocation_routes_to_the_assignee_from_an_empty_stack() {
        let task = routing_task("doing", &[]);
        assert_eq!(
            attention_stack_after_qa_revocation(&task, "Rowan"),
            vec!["Rowan"]
        );
    }

    #[test]
    fn qa_revocation_preserves_tom_off_doing_because_the_server_does_not_police_it() {
        // AC2, non-`doing` half: `attentionOwnerPolicyFailure` returns null
        // unless `task?.status !== 'doing'` fails, so the client must not start
        // rewriting stacks nothing enforces.
        let task = routing_task("acceptance", &["Ash", "Tom"]);
        assert_eq!(
            attention_stack_after_qa_revocation(&task, "Rowan"),
            vec!["Rowan", "Ash", "Tom"]
        );
    }

    #[test]
    fn qa_revocation_deduplicates_the_assignee_case_insensitively() {
        let task = routing_task("doing", &["rowan"]);
        assert_eq!(
            attention_stack_after_qa_revocation(&task, "Rowan"),
            vec!["Rowan"]
        );
    }

    #[test]
    fn qa_revocation_drops_tom_but_preserves_the_rest_of_the_tail_in_order() {
        let task = routing_task("doing", &["Ash", "Tom"]);
        assert_eq!(
            attention_stack_after_qa_revocation(&task, "Rowan"),
            vec!["Rowan", "Ash"]
        );
    }

    #[test]
    fn qa_revocation_trims_before_comparing_so_a_padded_tom_row_is_still_terminal() {
        let task = routing_task("doing", &[" Tom "]);
        assert_eq!(
            attention_stack_after_qa_revocation(&task, "Rowan"),
            vec!["Rowan"]
        );
    }

    /// AC4: pin the constraint as the server enforces it, not as a local copy.
    /// A duplicated Rust constant would satisfy the letter of this test and
    /// none of its purpose — it would keep passing after the server rule
    /// changed and let the client drift back into the 409.
    const ENFORCER: &str = include_str!(
        "../../../../services/tasks-api/src/routes/taskAttentionOwners.ts"
    );

    #[test]
    fn qa_revocation_matches_the_servers_terminal_tom_constraint() {
        assert!(
            ENFORCER.contains("tomPositions[0] !== 0 || owners.length !== 1"),
            "the Tasks API terminal-Tom rule changed shape; re-derive \
             attention_stack_after_qa_revocation against the new rule"
        );
        assert!(
            ENFORCER.contains("task?.status !== 'doing'"),
            "the Tasks API guard may no longer be doing-only; re-check whether \
             attention_stack_after_qa_revocation should preserve Tom off `doing`"
        );
    }

    #[test]
    fn qa_revocation_satisfies_the_enforcer_rule_a_that_lost_the_precedence_race() {
        // Rule A (actor must be quinn/tom) short-circuits before rule B, so
        // the observed error was rule B's and rule A never fired — which is
        // how a Tom-sole "fix" would have looked correct while depending on an
        // untested credential-to-actor coupling. Dropping Tom makes both rules
        // vacuous, so this asserts the outcome is legal under either actor.
        let task = routing_task("doing", &["Tom"]);
        let stack = attention_stack_after_qa_revocation(&task, "Rowan");
        assert!(
            !stack.iter().any(|owner| owner.eq_ignore_ascii_case("Tom")),
            "a stack with no Tom short-circuits both server rules regardless of actor"
        );
    }
    #[test]
    fn routing_does_not_surface_ash_before_delivery_evidence() {
        let task = routing_task("doing", &["Rowan", "Tom"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Rowan"]
        );
    }

    #[test]
    fn routing_puts_quinn_before_explicit_tom_handoff_while_doing() {
        let task = routing_task("doing", &["Tom"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }
    /// Task `fb9a7a3e` (Tom, 2026-11-16): the ordinary `qa_agent` gate-open
    /// no longer writes an explicit `Ash` row -- the queue's gate-owner
    /// fallback already surfaces Ash once Lobster's criteria are met in
    /// `doing`. The stale `Rowan` head is cleared (Rowan is the delivery
    /// assignee, a managed owner), not replaced with `Ash`.
    #[test]
    fn routing_clears_implementer_head_after_delivery_relying_on_the_gate_fallback() {
        let mut task = routing_task("doing", &["Rowan", "Tom"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            body: None,
            created_at: None,
        });
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }

    #[test]
    fn routing_keeps_delivery_work_with_assignee_while_lobster_evidence_is_open() {
        let mut task = routing_task("doing", &[]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("feature_task_lobster".to_string()),
            text: Some(
                "[feature-task-progress-checklist]\nDelivery evidence is incomplete.".to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("feature_task_lobster".to_string()),
            text: Some(
                "[lobster-state]\n```json\n{\"failureFingerprint\":\"delivery evidence missing\"}\n```"
                    .to_string(),
            ),
            ..Default::default()
        });

        assert_eq!(workflow_attention_owner(&task), None);
        assert_eq!(reconciled_attention_owners(&task), Vec::<String>::new());
    }

    #[test]
    fn routing_clears_legacy_checklist_attention_row_but_preserves_real_escalation() {
        let mut task = routing_task("doing", &["Rowan"]);
        task.attention_owner_details = vec![crate::TaskAttentionOwner {
            owner: "Rowan".to_string(),
            added_by: Some("Quinn".to_string()),
            note: Some(workflow_attention_reason(&task, "Rowan")),
        }];
        task.comments.push(TaskComment {
            text: Some(
                "[lobster-state]\n```json\n{\"failureFingerprint\":\"delivery evidence missing\"}\n```"
                    .to_string(),
            ),
            ..Default::default()
        });
        assert_eq!(reconciled_attention_owners(&task), Vec::<String>::new());

        task.attention_owner_details[0].note = Some(
            "Rowan must resolve a concrete external blocker before delivery can continue."
                .to_string(),
        );
        assert_eq!(reconciled_attention_owners(&task), vec!["Rowan"]);
    }

    #[test]
    fn routing_sends_deferred_qa_to_quinn_without_implicit_tom_escalation() {
        let mut task = routing_task("doing", &["Rowan"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some(
                "[qa-agent-deferred] AC1: repository-admin setup is outstanding.".to_string(),
            ),
            ..Default::default()
        });
        task.approvals.push(approval_row("qa_agent", "approved"));

        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Quinn"]
        );
    }

    /// Task `fb9a7a3e`: the capability-resolution resumption also relies on
    /// the gate fallback now -- once `[qa-agent-capability-resolved]` makes
    /// `qa_agent_deferred` false, this is the ordinary open gate, so the
    /// stale `Quinn` head is cleared rather than replaced with `Ash`.
    #[test]
    fn routing_clears_quinn_head_on_resolved_capability_deferral_then_stops_paging_the_assignee() {
        let mut task = routing_task("doing", &["Quinn", "Tom"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-deferred] AC1: external setup is outstanding.".to_string()),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Quinn".to_string()),
            text: Some(
                "[qa-agent-capability-resolved] External setup is now complete.".to_string(),
            ),
            ..Default::default()
        });

        assert_eq!(reconciled_attention_owners(&task), Vec::<String>::new());

        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-verified] AC1: mechanical checks pass.".to_string()),
            ..Default::default()
        });
        task.approvals.push(approval_row("qa_agent", "approved"));

        // A QA-verified delivery has no outstanding blocker, so the workflow
        // resolves to no explicit attention owner (task `1e8a430a`, D3). The
        // delivery assignee is no longer paged; the Quinn escalation row is
        // preserved because the reconciler only clears workflow-generated
        // head rows.
        assert_eq!(workflow_attention_owner(&task), None);
        let stack = reconciled_attention_owners(&task);
        assert!(
            !stack.iter().any(|owner| owner.eq_ignore_ascii_case("Rowan")),
            "a QA-verified delivery must not page the delivery assignee: {stack:?}"
        );
    }

    // ---- task 1e8a430a: routing precedence over stale QA blocked markers ----

    /// AC4: a stale blocked marker plus a fresh approval selects the
    /// verified path — no explicit attention owner, and no re-added
    /// delivery assignee.
    #[test]
    fn stale_blocked_marker_with_fresh_approval_selects_the_verified_path() {
        for (name, raw) in [
            (
                "de9d8594",
                include_str!("../fixtures/qa_routing/de9d8594-stale-qa-block.json"),
            ),
            (
                "0a803329",
                include_str!("../fixtures/qa_routing/0a803329-stale-qa-block.json"),
            ),
        ] {
            let task: Task = serde_json::from_str(raw)
                .unwrap_or_else(|error| panic!("{name} fixture must deserialize: {error}"));

            assert_eq!(
                workflow_attention_owner(&task),
                None,
                "{name}: a stale blocked marker must not select the delivery assignee"
            );
            let stack = reconciled_attention_owners(&task);
            assert!(
                !stack.iter().any(|owner| owner.eq_ignore_ascii_case("Rowan")),
                "{name}: the sweep must not re-add the delivery assignee: {stack:?}"
            );
        }
    }

    /// AC4: a genuinely newer blocked marker still selects the delivery
    /// assignee.
    ///
    /// Task `dbce028f`: only a verifier's evidence verdict is a delivery
    /// block. The fixture's marker is the lobster's generic QA-gate prompt,
    /// so the verdict shape is staged by re-authoring that one comment —
    /// the payload, the tag and the timestamps stay identical.
    #[test]
    fn current_blocked_marker_selects_the_delivery_assignee() {
        let mut task: Task = serde_json::from_str(include_str!(
            "../fixtures/qa_routing/0a803329-stale-qa-block.json"
        ))
        .expect("fixture must deserialize");

        // Make the blocked marker genuinely newer than the attestation.
        for comment in task.comments.iter_mut() {
            let text = comment.text.as_deref().unwrap_or_default();
            if text.starts_with("[qa-agent-blocked]") {
                comment.created_at = Some("2026-10-28T06:00:00.000Z".to_string());
                comment.author = Some("Ash".to_string());
            }
        }

        assert_eq!(
            workflow_attention_owner(&task),
            Some("Rowan".to_string()),
            "a blocked marker newer than the attestation must still route to the delivery assignee"
        );
        assert!(reconciled_attention_owners(&task)
            .iter()
            .any(|owner| owner.eq_ignore_ascii_case("Rowan")));
    }

    /// AC1/AC4: the same payload with the marker left as the lobster's
    /// generic QA-gate prompt must not select the delivery assignee.
    #[test]
    fn a_current_qa_gate_prompt_does_not_select_the_delivery_assignee() {
        let mut task: Task = serde_json::from_str(include_str!(
            "../fixtures/qa_routing/0a803329-stale-qa-block.json"
        ))
        .expect("fixture must deserialize");

        for comment in task.comments.iter_mut() {
            let text = comment.text.as_deref().unwrap_or_default();
            if text.starts_with("[qa-agent-blocked]") {
                comment.created_at = Some("2026-10-28T06:00:00.000Z".to_string());
            }
        }

        assert_ne!(
            workflow_attention_owner(&task),
            Some("Rowan".to_string()),
            "the lobster's generic QA-gate prompt must not route to the delivery assignee"
        );
        assert!(
            !reconciled_attention_owners(&task)
                .iter()
                .any(|owner| owner.eq_ignore_ascii_case("Rowan")),
            "the sweep must not re-add the delivery assignee"
        );
    }

    // ---- task dbce028f: QA-gate prompt vs evidence verdict ----

    /// AC1 (superseded by task `fb9a7a3e`): a generic QA-gate prompt on a
    /// delivery-complete task must not select the delivery assignee, and
    /// must not write an explicit `Ash` escalation row either — the QA
    /// gate owner is already actionable through the queue's gate-owner
    /// fallback (`agent_task_queue.py`), so an ordinary gate-open with no
    /// real blocker resolves to no explicit attention owner, same as the
    /// `qa_agent_verified` arm (task `1e8a430a`, decision D3).
    #[test]
    fn qa_gate_prompt_routes_to_no_explicit_owner_relying_on_the_gate_fallback() {
        let task: Task = serde_json::from_str(include_str!(
            "../fixtures/qa_routing/2c782afb-qa-gate-prompt.json"
        ))
        .expect("fixture must deserialize");

        assert_eq!(
            workflow_attention_owner(&task),
            None,
            "a generic QA-gate prompt must not write an explicit escalation row; the gate-owner fallback already surfaces Ash"
        );
        let stack = reconciled_attention_owners(&task);
        assert!(
            !stack.iter().any(|owner| owner.eq_ignore_ascii_case("Rowan")),
            "the sweep must not re-add the delivery assignee: {stack:?}"
        );
        assert!(
            stack.is_empty(),
            "an ordinary QA-gate-open state must not carry an explicit Ash row either: {stack:?}"
        );
    }

    /// AC2: a verifier's per-AC verdict on the same payload still routes to
    /// the delivery assignee, so a real evidence failure keeps its owner.
    #[test]
    fn evidence_verdict_selects_the_delivery_assignee() {
        let task: Task = serde_json::from_str(include_str!(
            "../fixtures/qa_routing/2c782afb-evidence-verdict.json"
        ))
        .expect("fixture must deserialize");

        assert_eq!(
            workflow_attention_owner(&task),
            Some("Rowan".to_string()),
            "an evidence verdict must route to the delivery assignee"
        );
        assert!(reconciled_attention_owners(&task)
            .iter()
            .any(|owner| owner.eq_ignore_ascii_case("Rowan")));
    }

    /// AC4: the two fixtures differ only in the blocked marker comment, so
    /// the routing difference is caused by the marker kind alone.
    #[test]
    fn both_marker_kinds_share_the_fixture_corpus() {
        let mut prompt: serde_json::Value = serde_json::from_str(include_str!(
            "../fixtures/qa_routing/2c782afb-qa-gate-prompt.json"
        ))
        .expect("prompt fixture must parse");
        let mut verdict: serde_json::Value = serde_json::from_str(include_str!(
            "../fixtures/qa_routing/2c782afb-evidence-verdict.json"
        ))
        .expect("verdict fixture must parse");

        for value in [&mut prompt, &mut verdict] {
            let object = value.as_object_mut().expect("fixtures must be objects");
            object.remove("_source");
            object.remove("id");
            object.remove("title");
            let comments = object
                .get_mut("comments")
                .and_then(|comments| comments.as_array_mut())
                .expect("fixtures must carry comments");
            comments.retain(|comment| {
                !comment
                    .get("text")
                    .and_then(|text| text.as_str())
                    .is_some_and(|text| text.contains("[qa-agent-blocked]"))
            });
        }

        assert_eq!(
            prompt, verdict,
            "the paired fixtures must differ only in the blocked marker comment"
        );
    }

    /// Task `fb9a7a3e`: the legacy `[quinn-resolved]` resumption also
    /// relies on the gate fallback now. Once the comment makes
    /// `qa_agent_deferred` false again, this is just the ordinary open gate
    /// -- the stale `Quinn` head is cleared, not replaced with `Ash`.
    #[test]
    fn routing_clears_quinn_head_on_legacy_resolved_capability_marker() {
        let mut task = routing_task("doing", &["Quinn"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-deferred] AC1: external setup is outstanding.".to_string()),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Quinn".to_string()),
            text: Some("[quinn-resolved] External setup is now complete.".to_string()),
            ..Default::default()
        });

        assert_eq!(reconciled_attention_owners(&task), Vec::<String>::new());
    }

    #[test]
    fn routing_sends_ordinary_qa_block_back_to_rowan_after_lobster_comment() {
        let mut task = routing_task("doing", &["Ash", "Quinn", "Tom"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-blocked] AC2: cited test fails.".to_string()),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("feature_task_lobster".to_string()),
            text: Some("[lobster-state] {\"openclawNeeded\": false}".to_string()),
            ..Default::default()
        });

        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Rowan"]
        );
    }

    #[test]
    fn routing_never_surfaces_pending_acceptance_to_tom_while_doing() {
        let mut task = routing_task("doing", &["Tom"]);
        task.approvals.push(approval_row("accepted", "pending"));
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-blocked] AC1: missing regression evidence.".to_string()),
            ..Default::default()
        });

        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Rowan"]
        );
    }

    #[test]
    fn routing_ignores_legacy_escalation_comment_when_deferred_qa_replaces_rowan() {
        let mut task = routing_task("doing", &["Rowan", "Tom"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-deferred] AC1: pending admin action.".to_string()),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Quinn".to_string()),
            text: Some(
                "[quinn-escalation] Tom must provision the external credential.".to_string(),
            ),
            ..Default::default()
        });

        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Quinn"]
        );
    }

    #[test]
    fn routing_removes_quinn_after_capability_extension_dependency_is_linked() {
        let mut task = routing_task("doing", &["Quinn", "Tom"]);
        task.dependency_blocked = true;
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some(
                "[qa-agent-deferred] AC1: the required verifier capability is unavailable."
                    .to_string(),
            ),
            ..Default::default()
        });

        assert!(reconciled_attention_owners(&task).is_empty());
    }

    #[test]
    fn routing_returns_to_ash_after_capability_extension_completes() {
        let mut task = routing_task("doing", &["Quinn", "Tom"]);
        task.depends_on = vec![crate::TaskDependency {
            status: "done".to_string(),
        }];
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some(
                "[qa-agent-deferred] AC1: the required verifier capability is unavailable."
                    .to_string(),
            ),
            ..Default::default()
        });

        assert_eq!(reconciled_attention_owners(&task), vec!["Ash"]);
    }
    #[test]
    fn routing_preserves_rowan_handoff_when_ash_is_last_commenter() {
        let mut task = routing_task("doing", &["Rowan", "Tom"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            body: None,
            created_at: None,
        });
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-blocked] Route back to Rowan.".to_string()),
            body: None,
            created_at: None,
        });
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Rowan"]
        );
    }
    /// Task `fb9a7a3e`: resuming delivery after a stale block also relies
    /// on the gate fallback now -- Rowan's re-delivery reopens the ordinary
    /// `qa_agent` gate, which no longer writes an explicit `Ash` row.
    #[test]
    fn routing_clears_implementer_head_after_delivery_comments_again() {
        let mut task = routing_task("doing", &["Rowan", "Tom"]);
        task.comments.push(TaskComment {
            author: Some("Ash".to_string()),
            text: Some("[qa-agent-blocked] Route back to Rowan.".to_string()),
            body: None,
            created_at: None,
        });
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some("Collected the requested runtime evidence.".to_string()),
            body: None,
            created_at: None,
        });
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            body: None,
            created_at: None,
        });
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }
    /// A stack headed by the delivery assignee at the baseline acceptance gate
    /// is no longer rewritten as "Tom" (task `91a6a3ea`). The managed head is
    /// removed instead, and the tail is copied byte-for-byte.
    #[test]
    fn routing_removes_stale_implementer_head_at_baseline_acceptance() {
        let task = routing_task("acceptance", &["Rowan", "Ash", "Rowan", "Tom"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Ash", "Rowan", "Tom"]
        );
    }
    #[test]
    fn routing_removes_satisfied_managed_owner_and_is_idempotent() {
        let mut task = routing_task("acceptance", &["Tom", "Rowan", "Tom"]);
        task.approvals.push(TaskApproval {
            approval_type: "accepted".to_string(),
            state: "approved".to_string(),
            ..TaskApproval::default()
        });
        let once = crate::spec_check_ready::reconciled_attention_owners(&task);
        assert_eq!(once, vec!["Rowan", "Tom"]);
        task.attention_owners = once.clone();
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            once
        );
    }
    #[test]
    fn routing_preserves_unrelated_head_and_duplicate_tail_slots() {
        let task = routing_task("acceptance", &["Lox", "Rowan", "Tom", "Tom"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Tom", "Lox", "Rowan", "Tom", "Tom"]
        );
    }
    /// A reason-bearing Tom row created by Quinn is the terminal action on a
    /// `doing` task. Lobster must not displace it with a future workflow gate
    /// or preserve dormant tail owners.
    #[test]
    fn routing_preserves_structured_quinn_to_tom_terminal_handoff() {
        let mut task = routing_task("doing", &["Tom", "Quinn", "Ash"]);
        task.attention_owner_details = vec![crate::TaskAttentionOwner {
            owner: "Tom".to_string(),
            added_by: Some("Quinn".to_string()),
            note: Some("Tom must provision the external credential now.".to_string()),
        }];
        task.comments.push(TaskComment {
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            body: None,
            ..TaskComment::default()
        });
        task.approvals.push(TaskApproval {
            approval_type: "qa_agent".to_string(),
            state: "approved".to_string(),
            ..TaskApproval::default()
        });
        let once = crate::spec_check_ready::reconciled_attention_owners(&task);
        assert_eq!(once, vec!["Tom"]);
        task.attention_owners = once.clone();
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            once
        );
    }
    /// Legacy escalation comments are audit text only and cannot preserve a
    /// Tom row while a task is still doing.
    #[test]
    fn routing_drops_tom_despite_legacy_escalation_comment() {
        let mut task = routing_task("doing", &["Tom", "Quinn", "Ash"]);
        task.comments.push(TaskComment {
            author: Some("Quinn".to_string()),
            text: Some(
                "[quinn-escalation] Tom must provision the external credential.".to_string(),
            ),
            ..Default::default()
        });
        task.approvals.push(TaskApproval {
            approval_type: "tech_design".to_string(),
            state: "approved".to_string(),
            ..TaskApproval::default()
        });
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Quinn", "Ash"]
        );
    }
    #[test]
    fn routing_keeps_tom_head_for_pending_acceptance() {
        let task = routing_task("acceptance", &["Tom", "Quinn", "Ash"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Tom", "Quinn", "Ash"]
        );
    }

    /// Tom reported (2026-10-09) that every task reaching `acceptance`
    /// picked up a redundant `attentionOwners = ["Tom"]` row with the reason
    /// "Final acceptance approval is required." -- even though a task with
    /// an empty attention stack already surfaces Tom as the normal next
    /// actor via the derived `workflowGates` fallback (see
    /// docs/systems/tasks.md, "acceptance -> accepted"). An explicit row for
    /// that baseline case duplicates the signal and pages Tom for a state
    /// he already expects.
    #[test]
    fn routing_does_not_page_tom_for_baseline_pending_acceptance() {
        let task = routing_task("acceptance", &[]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }

    /// A non-empty stack at acceptance headed by the delivery assignee used to
    /// be rewritten as "Tom" -- which is exactly the duplicate row this task
    /// exists to remove (task `91a6a3ea`). The managed head is now removed
    /// instead, so the baseline case yields the same empty stack as an
    /// empty-stack acceptance does.
    #[test]
    fn routing_removes_stale_assignee_head_at_baseline_acceptance() {
        let task = routing_task("acceptance", &["Rowan"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }

    /// AC4 (task `91a6a3ea`): the regression this fix exists for. A task that
    /// reached `acceptance` with the QA owner still at the head of the stack
    /// took the *replace* branch, which rewrote that head as "Tom" and
    /// reintroduced the duplicate row the empty-stack suppression was written
    /// to prevent. The replace branch now removes the managed owner instead,
    /// so the resulting stack is empty -- the same outcome the already-covered
    /// insert-branch (empty stack) case produces.
    #[test]
    fn routing_does_not_promote_ash_head_to_tom_at_baseline_acceptance() {
        let task = routing_task("acceptance", &["Ash"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }

    /// AC4 (task `91a6a3ea`): the same regression for the other managed head
    /// the workflow owns at acceptance -- Quinn's slot.
    #[test]
    fn routing_does_not_promote_quinn_head_to_tom_at_baseline_acceptance() {
        let task = routing_task("acceptance", &["Quinn"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }

    /// AC3 (task `91a6a3ea`, updated by task `fb9a7a3e`): the removal is
    /// scoped to the baseline `acceptance -> accepted` gate, but the
    /// `doing`-stage QA handoff no longer replaces a managed head with an
    /// explicit `Ash` row either — ordinary gate-open is not a genuine
    /// blocker, so a stale Quinn head is cleared (not replaced) and the QA
    /// gate owner is surfaced through the queue's gate-owner fallback
    /// instead (task `1e8a430a`, decision D3).
    #[test]
    fn routing_clears_managed_head_at_the_doing_stage_qa_handoff_instead_of_replacing_it() {
        let mut task = routing_task("doing", &["Quinn"]);
        task.comments.push(TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/999"
                    .to_string(),
            ),
            ..Default::default()
        });
        assert_eq!(workflow_attention_owner(&task), None);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            Vec::<String>::new()
        );
    }

    /// A non-empty stack headed by an unrelated owner (not the assignee, not
    /// a managed Quinn/Ash slot) at acceptance must still get Tom inserted
    /// at the front, preserving the existing tail -- this is a genuine
    /// stale/unrelated-owner correction, not the baseline case.
    #[test]
    fn routing_still_inserts_tom_ahead_of_unrelated_stale_owner_at_acceptance() {
        let task = routing_task("acceptance", &["Lox"]);
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Tom", "Lox"]
        );
    }

    /// The baseline-acceptance suppression is specific to Tom's gate; Quinn
    /// paging into an empty stack at `ready` (tech design) must still
    /// happen -- but only once the gate's INPUT exists. With no
    /// `[tech-design]` comment and no `[tech-design-not-required]` waiver the
    /// approver has nothing to certify, so the delivery owner -- who owes
    /// the input -- is routed instead (task `221d02ad`).
    #[test]
    fn routing_still_pages_quinn_into_empty_stack_at_ready() {
        let mut task = routing_task("ready", &[]);
        task.comments = vec![crate::TaskComment {
            text: Some(
                "[tech-design] https://github.com/Stoffer-Industries/sindustries/blob/main/docs/specs/task-8399197b-tech-design.md"
                    .to_string(),
            ),
            ..Default::default()
        }];
        assert_eq!(
            crate::spec_check_ready::reconciled_attention_owners(&task),
            vec!["Quinn"]
        );
    }
    #[test]
    fn workflow_handoff_serializes_tasks_api_role_id_contract() {
        let value = serde_json::to_value(crate::spec_check_ready::workflow_handoff(
            "product_spec_approver",
            "spec",
            "Product spec approval is required",
        ))
        .unwrap();
        assert_eq!(value["roleId"], "product_spec_approver");
        assert!(value.get("role").is_none());
    }
    #[test]
    fn spec_check_skips_legacy_mutation_for_any_approved_spec_actor() {
        let task = Task {
            approvals: vec![TaskApproval {
                approval_type: "spec".to_string(),
                state: "approved".to_string(),
                owner: Some("Quinn".to_string()),
                ..TaskApproval::default()
            }],
            ..Task::default()
        };

        assert!(task_approvals::spec_check_should_skip_legacy_mutation(
            &task
        ));
    }
    #[test]
    fn spec_check_keeps_legacy_mutation_available_without_approved_spec() {
        let task = Task {
            approvals: vec![approval_row("spec", "revoked")],
            ..Task::default()
        };

        assert!(!task_approvals::spec_check_should_skip_legacy_mutation(
            &task
        ));
    }
    #[test]
    fn spec_gate_accepts_structured_approval_row() {
        let repo = tempdir().unwrap();
        let workspace = tempdir().unwrap();
        let spec_path = workspace.path().join("brain/tasks/specs/example.md");
        fs::create_dir_all(spec_path.parent().unwrap()).unwrap();
        fs::write(
            &spec_path,
            "- [ ] **Approved by Tom**

## Acceptance Criteria
- [ ] Implementation-ready criteria",
        )
        .unwrap();

        let task = Task {
            description: Some(
                "**Spec:** brain/tasks/specs/example.md
- [x] **Approved by Tom**

## Acceptance Criteria
- [ ] Build it

## Workstreams
- Owner: Implementer
  ACs: AC1"
                    .to_string(),
            ),
            approvals: vec![approval_row("spec", "approved")],
            ..Task::default()
        };

        assert!(lobster_state::spec_failures(&task, repo.path(), workspace.path()).is_empty());
    }
    #[test]
    fn spec_check_detects_manually_advanced_task_without_checksum() {
        let task = Task {
            id: "task-manually-advanced".to_string(),
            status: "acceptance".to_string(),
            spec_checksum: None,
            description: Some("No spec line here".to_string()),
            ..Task::default()
        };
        let repo = tempdir().unwrap();
        let workspace = tempdir().unwrap();
        let failures =
            lobster_state::missing_spec_checksum_failures(&task, repo.path(), workspace.path());
        assert!(
            !failures.is_empty(),
            "expected failures for manually-advanced task without checksum"
        );
        assert!(failures
            .iter()
            .any(|f| f.contains("no stored `specChecksum`")));
        assert!(failures.iter().any(|f| f.contains("**Spec:**")));
    }
    #[test]
    fn spec_check_allows_past_open_task_with_valid_checksum() {
        let task = Task {
            id: "task-legit-ready".to_string(),
            status: "acceptance".to_string(),
            spec_checksum: Some("abc123".to_string()),
            description: Some("## Acceptance Criteria\n- [ ] AC1".to_string()),
            ..Task::default()
        };
        let repo = tempdir().unwrap();
        let workspace = tempdir().unwrap();
        assert!(lobster_state::missing_spec_checksum_failures(
            &task,
            repo.path(),
            workspace.path()
        )
        .is_empty());

        // A task with a stored checksum is already past "open" legitimately — spec_checksum_failures
        // (not spec_failures) is the gate from here on, so we just confirm no spec drift.
        let failures = product_spec_parsing::spec_checksum_failures(&task);
        // checksum "abc123" won't match the real computed checksum, so drift is detected —
        // that's correct behaviour: the stored checksum must match current ACs.
        assert!(
            !failures.is_empty(),
            "expected drift for mismatched checksum"
        );
        assert!(failures[0].contains("Spec drift detected"));
    }
}
