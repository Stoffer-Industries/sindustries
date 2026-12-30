use anyhow::Result;
use clap::{ArgAction, Parser, Subcommand};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

mod ac_check;
mod ac_audit;
mod ac_parsing;
mod analytics;
mod analytics_replay;
mod api_client;
mod api_conditional;
mod api_retry;
mod brain_spec_lifecycle;
mod brain_spec_reconcile;
mod cli_utils;
mod feedback_aggregate;
mod git_worktree;
mod lobster_state;
mod post_merge;
mod pr_gates;
mod product_spec_parsing;
mod qa_evidence_attest;
mod qa_evidence_drift;
mod spec_check_ready;
mod task_approvals;
#[cfg(test)]
mod tests_integration;
mod verify_delivery;

/// Serialises every test that mutates a process-global environment variable.
///
/// Cargo runs unit tests in parallel, so two tests that both rewrite the same
/// variable can restore each other's view of the previous value and leave the
/// environment permanently wrong. ONE crate-level lock for all of them: a
/// second, module-private lock would NOT serialise against this one, so a
/// module that added its own would quietly reintroduce the race.
#[cfg(test)]
pub(crate) static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Comment author is derived from the authenticated actor at the API
// boundary (task 0719a8e3); this workflow no longer carries a literal
// "Lobster" author fallback.
pub(crate) const WORKFLOW: &str = "feature-task-workflow";
pub(crate) const CODE_TASK_WORKFLOW: &str = "code-task-workflow";
pub(crate) const STATE_TAG: &str = "[lobster-state]";
pub(crate) const STATUS_ORDER: [&str; 5] = ["open", "ready", "doing", "acceptance", "done"];

#[derive(Parser)]
#[command(name = "feature-task")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    LoadTask {
        #[arg(long)]
        base_url: String,
        #[arg(long)]
        task_id: String,
    },
    SpecCheck(StageArgs),
    ReadyChecks(StageArgs),
    /// Grade a candidate PR body against a task description, offline.
    ///
    /// Runs the same AC gates `verify-delivery` runs, so a PR author can
    /// check a body before opening the PR, and the model-eval harness can
    /// grade a candidate body with the production parser instead of a
    /// reimplementation of it.
    AcCheck(AcCheckArgs),
    /// Read-only sweep for tasks whose acceptance criteria the AC-coverage
    /// gate cannot see. Reads a task snapshot from disk, writes a report to
    /// stdout, mutates nothing.
    AcAudit(AcAuditArgs),
    VerifyDelivery(StageArgs),
    FeedbackAggregate(StageArgs),
    PostMerge(StageArgs),
    CodeTaskTechDesignCheck(StageArgs),
    CodeTaskReadyChecks(StageArgs),
    CodeTaskVerifyDelivery(StageArgs),
    /// Reconcile Tom's checked approval marker on open brain task specs into
    /// the authoritative structured `spec` TaskApproval row.
    ReconcileBrainSpecApprovals(ReconcileBrainSpecApprovalsArgs),
    /// Reconciliation sweep: visit every task with `status=done` (optionally
    /// filtered by `--assignee`) and archive any spec still under
    /// `brain/tasks/specs/in-progress/`. Used to close the historical backlog
    /// and to recover when a single post_merge run skipped the archive step
    /// (e.g. iCloud/TCC `Operation not permitted`).
    ArchiveDoneTaskSpecsSweep(ArchiveDoneTaskSpecsSweepArgs),
    Analytics(AnalyticsArgs),
    /// Mint a live AC-evidence attestation for a PR: runs the same
    /// `mechanical_evidence_failures` the lobster's delivery gate runs, and
    /// emits `{ prNumber, headSha, acSectionDigest, failures[], verifiedAt }`.
    /// Ash calls this immediately before writing its `qa_agent` approval;
    /// the Tasks API refuses an approval without a matching attestation
    /// (AC1 of task ad8346ee).
    MechanicalEvidenceCheck(MechanicalEvidenceCheckArgs),
    /// Revoke a granted `qa_agent` approval on an explicit human report that
    /// a live surface contradicts the approved verdict (e.g. a pre-auth
    /// sign-up CTA the AC forbids, found on the actual product after Ash's
    /// grant). Distinct from AC3's automatic drift detector, which only
    /// fires on a mechanical pin mismatch (SHA / digest / PR number) and has
    /// nothing to key off when the evidence itself was read from the wrong
    /// state or the wrong surface. `--reason` is required and must name the
    /// specific contradiction; an unexplained revocation is refused.
    InvalidateQaApproval(InvalidateQaApprovalArgs),
}

#[derive(Parser, Clone)]
pub(crate) struct InvalidateQaApprovalArgs {
    #[arg(long, default_value = "http://localhost:4001/api/v1")]
    base_url: String,
    #[arg(long, default_value_t = false, action = ArgAction::Set)]
    dry_run: bool,
    #[arg(long)]
    task_id: String,
    /// What live evidence contradicts the approved verdict. Required and
    /// must be non-empty — see `invalidate_qa_approval_for_live_contradiction`
    /// for why an unexplained revocation is refused rather than accepted.
    #[arg(long)]
    reason: String,
}

#[derive(Parser, Clone)]
struct MechanicalEvidenceCheckArgs {
    #[arg(long, default_value = "http://localhost:4001/api/v1")]
    base_url: String,
    #[arg(long)]
    task_id: String,
    /// PR URL (or number) the attestation is computed against.
    ///
    /// Optional on purpose: when omitted, the PR is derived from the task's
    /// most recent `[implementer-prs]` comment using the same
    /// `latest_implementer_pr_urls` the delivery gate uses. That keeps PR
    /// selection in exactly one place — a caller that had to name the PR
    /// itself would either reimplement this rule in another language or,
    /// worse, guess and attest against the wrong PR.
    ///
    /// Pass it explicitly only when the derived set is ambiguous.
    #[arg(long)]
    pr_url: Option<String>,
}

#[derive(Parser, Clone)]
pub(crate) struct ArchiveDoneTaskSpecsSweepArgs {
    #[arg(long, default_value = "http://localhost:4001/api/v1")]
    base_url: String,
    #[arg(long, default_value_t = false, action = ArgAction::Set)]
    dry_run: bool,
    #[arg(long, default_value = ".")]
    repo: PathBuf,
    #[arg(long)]
    workspace_root: Option<PathBuf>,
    #[arg(long)]
    assignee: Option<String>,
}

#[derive(Parser, Clone)]
struct ReconcileBrainSpecApprovalsArgs {
    #[arg(long, default_value = "http://localhost:4001/api/v1")]
    base_url: String,
    #[arg(long, default_value_t = false, action = ArgAction::Set)]
    dry_run: bool,
    #[arg(long)]
    workspace_root: PathBuf,
}

#[derive(Parser, Clone)]
pub(crate) struct AnalyticsArgs {
    #[arg(long, default_value = "http://localhost:4001/api/v1")]
    base_url: String,
    #[command(subcommand)]
    action: AnalyticsAction,
}

#[derive(Subcommand, Clone)]
pub(crate) enum AnalyticsAction {
    /// Replay a task's lifecycle analytics events in chronological order
    /// (AC5 of task f170e344).
    Replay {
        #[arg(long)]
        task_id: String,
    },
}

#[derive(Parser, Clone)]
pub(crate) struct AcCheckArgs {
    /// Task description file (the ACs the PR body must cover).
    #[arg(long)]
    pub(crate) task_description: PathBuf,
    /// Candidate PR body file to grade.
    #[arg(long)]
    pub(crate) pr_body: PathBuf,
    /// Optional newline-delimited list of files changed in the PR.
    #[arg(long, default_value = "")]
    pub(crate) pr_files: PathBuf,
    /// Task id, used only in failure messages.
    #[arg(long, default_value = "offline")]
    pub(crate) task_id: String,
    /// PR URL, used only in failure messages.
    #[arg(long, default_value = "")]
    pub(crate) pr_url: String,
}

#[derive(Parser, Clone)]
pub(crate) struct AcAuditArgs {
    /// JSON snapshot of tasks: `{"tasks":[{"id","title","status","description"}]}`.
    #[arg(long)]
    pub(crate) tasks: PathBuf,
}

#[derive(Parser, Clone)]
pub(crate) struct StageArgs {
    #[arg(long, default_value = "http://localhost:4001/api/v1")]
    base_url: String,
    #[arg(long, default_value_t = false, action = ArgAction::Set)]
    dry_run: bool,
    #[arg(long, default_value = ".")]
    repo: PathBuf,
    #[arg(long)]
    workspace_root: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Envelope {
    criteria_met: bool,
    already_past: bool,
    action_taken: String,
    task: Task,
    lobster_state: LobsterState,
    failures: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Task {
    id: String,
    title: String,
    #[serde(default)]
    description: Option<String>,
    status: String,
    #[serde(default)]
    assignee: Option<String>,
    #[serde(default)]
    blocked: bool,
    #[serde(default)]
    dependency_blocked: bool,
    #[serde(default)]
    depends_on: Vec<TaskDependency>,
    #[serde(default)]
    task_type: Option<String>,
    #[serde(default)]
    spec_checksum: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    comments: Vec<TaskComment>,
    /// Structured approvals embedded in the task payload by the Tasks API
    /// after PR #370. Empty when the task has no rows yet or the API
    /// response predates PR #370. The lobster reads from this collection
    /// as the sole approval gate source.
    #[serde(default)]
    approvals: Vec<TaskApproval>,
    /// Ordered blocker/handoff stack. Position 0 is the next actionable owner;
    /// later entries are escalation targets and repeated people are valid.
    #[serde(default)]
    attention_owners: Vec<String>,
    /// Detail rows are used by workflow reconciliation to detect legacy
    /// owner rows that were created without an actor/reason.
    #[serde(default)]
    attention_owner_details: Vec<TaskAttentionOwner>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskDependency {
    status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveWorkflowHandoff {
    role_id: String,
    #[serde(default)]
    gate: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
// The Tasks API returns comment timestamps as `createdAt`. Without this
// rename `created_at` stayed `None` for every comment the workflow read,
// which silently disabled the QA-verdict staleness guard in
// `task_approvals::latest_qa_verdict` — it compares a comment's
// `created_at` against the approval's `approved_at` and skips every
// comment whose timestamp is missing, so no verdict comment could ever
// be seen once an approval row carried an `approved_at`.
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskComment {
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskAttentionOwner {
    #[serde(default)]
    owner: String,
    #[serde(default)]
    added_by: Option<String>,
    #[serde(default)]
    note: Option<String>,
}

/// Structured approval row embedded in the Tasks API task payload after
/// PR #370 (task `ffa30da7` WS1). Mirrors `TaskApproval` in
/// `services/tasks-api/prisma/schema.prisma`. The `type` field is named
/// `approval_type` in Rust because `type` is a reserved keyword; serde
/// uses `rename` so the JSON field stays `type`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct TaskApproval {
    #[serde(default)]
    id: Option<String>,
    #[serde(rename = "type", default)]
    approval_type: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    approved_at: Option<String>,
    /// PR head SHA this `qa_agent` approval was verified against (AC2 of
    /// task ad8346ee). `None` on rows written before the migration; read as
    /// stale rather than trusted, so a legacy grant is re-checked rather
    /// than silently honoured.
    #[serde(default)]
    verified_pr_head_sha: Option<String>,
    /// PR *number* this `qa_agent` approval was verified against.
    ///
    /// `verified_pr_head_sha` records what was checked but not which PR it was
    /// checked on, so the invalidation pass had nothing to compare a task's
    /// currently-linked PR against — the #803 -> replacement-PR shape, where
    /// the SHA and digest pins still match a PR that no longer belongs to the
    /// task. `None` on rows written before the migration; read as stale rather
    /// than trusted.
    #[serde(default)]
    verified_pr_number: Option<i64>,
    /// SHA-256 over the normalised AC-evidence section of the PR body at
    /// verification time. Pins the *evidence* independently of the head
    /// SHA, because the `39667e62` incident was a body edit that need not
    /// move the head at all (AC3 of task ad8346ee).
    #[serde(default)]
    verified_ac_section_digest: Option<String>,
    /// How this `qa_agent` grant was earned: `attested` (Ash's mechanical
    /// verification) or `human_override` (Tom's requested override, sealed
    /// by this workflow). `None` on a pending row and on legacy rows
    /// written before the override migration.
    ///
    /// The workflow treats both sources alike: a sealed override is a real
    /// grant with real pins, so it is revalidated and revoked by exactly
    /// the same drift check as an attested grant.
    #[serde(default)]
    qa_grant_source: Option<String>,
    /// Id of the human-override request currently parked on this row.
    ///
    /// `Some` means a request is outstanding: Tom asked for an override and
    /// the next `verify_delivery` pass seals it against the task's live
    /// delivery PR. `None` when no request is outstanding — including after
    /// a seal, which consumes the request id exactly once.
    #[serde(default)]
    override_request_id: Option<String>,
    /// Server-derived identity of the human who requested the override.
    /// Read-only: the workflow never supplies it, and the API rejects a
    /// caller that tries to forge it.
    #[serde(default)]
    override_requested_by: Option<String>,
    /// When the override was requested.
    #[serde(default)]
    override_requested_at: Option<String>,
    /// The required human reason for the override. It becomes the grant's
    /// `note` when the request is sealed.
    #[serde(default)]
    override_reason: Option<String>,
    #[serde(default)]
    revoked_at: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LobsterState {
    version: u8,
    workflow: String,
    #[serde(default)]
    last_orchestrated_at: Option<String>,
    #[serde(default)]
    pr_urls: Vec<String>,
    #[serde(default)]
    review_feedback_routed_at: Option<String>,
    #[serde(default)]
    openclaw_needed: bool,
    #[serde(default)]
    openclaw_done: bool,
    #[serde(default)]
    system_spec_path: Option<String>,
    #[serde(default)]
    no_system_spec_change_reason: Option<String>,
    #[serde(default)]
    failure_fingerprint: Option<String>,
    /// True when the lobster has already PATCHed the task description to
    /// uncheck the `Approved by Tom` marker for the current drift episode.
    /// Used for idempotent re-runs.
    #[serde(default)]
    spec_drift_uncheck_applied: Option<bool>,
}

impl Default for LobsterState {
    fn default() -> Self {
        Self {
            version: 1,
            workflow: WORKFLOW.to_string(),
            last_orchestrated_at: None,
            pr_urls: Vec::new(),
            review_feedback_routed_at: None,
            openclaw_needed: false,
            openclaw_done: false,
            system_spec_path: None,
            no_system_spec_change_reason: None,
            failure_fingerprint: None,
            spec_drift_uncheck_applied: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProductSpecRef {
    path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Workstream {
    owner: String,
    body: String,
}

// `ApiStatusError` + `Display` + `Error` moved to `api_client.rs` in
// PR-G (W37 A3 main.rs carve).

fn main() -> Result<()> {
    let cli = Cli::parse();

    let output = match cli.command {
        // `mechanical-evidence-check` emits an attestation rather than the
        // standard `Envelope`. It is not a stage transition, so it has no
        // lobster-state side effects and must not be wrapped in one.
        Commands::AcCheck(args) => {
            // `ac-check` reports a verdict rather than performing a stage
            // transition, so it emits its own JSON and no lobster state.
            let report = crate::ac_check::ac_check(&args)?;
            let ok = serde_json::from_str::<serde_json::Value>(&report)?
                .get("ok")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !ok {
                // The report is printed first so the caller can read the
                // failures; the exit code is the machine-checkable verdict.
                println!("{report}");
                std::process::exit(1);
            }
            report
        }
        Commands::AcAudit(args) => {
            // `ac-audit` reports a sweep result rather than performing a
            // stage transition, so it emits its own JSON and no lobster
            // state. It is read-only: it never calls the Tasks API.
            crate::ac_audit::ac_audit(&args)?
        }
        Commands::MechanicalEvidenceCheck(args) => {
            let attestation = qa_evidence_attest::mechanical_evidence_check(
                &args.base_url,
                &args.task_id,
                args.pr_url.as_deref(),
            )?;
            serde_json::to_string_pretty(&attestation)?
        }
        // Not a stage transition and not an attestation computation, so it
        // emits its own small JSON result rather than either shape.
        Commands::InvalidateQaApproval(args) => {
            let invalidated = crate::verify_delivery::invalidate_qa_approval_for_live_contradiction(
                &args.base_url,
                args.dry_run,
                &args.task_id,
                &args.reason,
            )?;
            serde_json::to_string_pretty(&serde_json::json!({
                "taskId": args.task_id,
                "reason": args.reason,
                "dryRun": args.dry_run,
                "invalidated": invalidated,
            }))?
        }
        command => {
            let envelope = match command {
                Commands::LoadTask { base_url, task_id } => {
                    cli_utils::load_task(&base_url, &task_id)?
                }
                Commands::SpecCheck(args) => spec_check_ready::spec_check(args)?,
                Commands::ReadyChecks(args) => spec_check_ready::ready_checks(args)?,
                Commands::VerifyDelivery(args) => crate::verify_delivery::verify_delivery(args)?,
                Commands::FeedbackAggregate(args) => feedback_aggregate::feedback_aggregate(args)?,
                Commands::PostMerge(args) => crate::post_merge::post_merge(args)?,
                Commands::CodeTaskTechDesignCheck(args) => {
                    spec_check_ready::code_task_tech_design_check(args)?
                }
                Commands::CodeTaskReadyChecks(args) => {
                    spec_check_ready::code_task_ready_checks(args)?
                }
                Commands::CodeTaskVerifyDelivery(args) => {
                    crate::verify_delivery::code_task_verify_delivery(args)?
                }
                Commands::ReconcileBrainSpecApprovals(args) => {
                    reconcile_brain_spec_approvals(args)?
                }
                Commands::ArchiveDoneTaskSpecsSweep(args) => {
                    brain_spec_lifecycle::archive_done_task_specs_sweep(args)?
                }
                Commands::Analytics(args) => analytics_replay::analytics_replay(args)?,
                // Handled above; unreachable after the outer match arm.
                Commands::MechanicalEvidenceCheck(_) => {
                    unreachable!("mechanical-evidence-check is handled in the outer match")
                }
                Commands::AcCheck(_) => {
                    unreachable!("ac-check is handled in the outer match")
                }
                Commands::AcAudit(_) => {
                    unreachable!("ac-audit is handled in the outer match")
                }
                Commands::InvalidateQaApproval(_) => {
                    unreachable!("invalidate-qa-approval is handled in the outer match")
                }
            };
            serde_json::to_string_pretty(&envelope)?
        }
    };
    println!("{output}");
    Ok(())
}

// `gh_command` / `pr_body` / `load_task` moved to `cli_utils.rs` in
// Slice 2 (W38+ second tranche main.rs carve). Cross-module consumers
// reference these helpers via `crate::cli_utils::{gh_command, pr_body,
// load_task}` — same `pub(crate)` shape as the W37 first-tranche carve.

// `open -> ready` / `ready -> doing` stage handlers (`spec_check`,
// `ready_checks`, `code_task_tech_design_check`, `code_task_ready_checks`)
// and the workflow-attention reconcile cluster (`workflow_attention_owner`,
// `ash_was_last_commenter`, `managed_owner_reason_satisfied`,
// `reconciled_attention_owners`, `reconcile_workflow_attention`,
// `workflow_handoff`, `transition_or_block`) — moved to
// `spec_check_ready.rs` in PR-J (W37 A3 main.rs carve). Imported here as
// `crate::spec_check_ready::{spec_check, ready_checks,
// code_task_tech_design_check, code_task_ready_checks,
// workflow_handoff, reconcile_workflow_attention,
// transition_or_block}`. Cross-module consumers (`feedback_aggregate.rs`,
// `post_merge.rs`, `verify_delivery.rs`) reference the helpers via
// `crate::spec_check_ready::*` paths per the W37 carve convention.

// ---- Spec resync path helpers (AC4) ----
//
// The lobster resync writes back to the brain spec file referenced from the
// task description. The task's `**Spec:** <path>` is trusted as the intended
// spec target, but resync should still never write outside the workspace brain.
// Safety gates:
//
//   1. The resolved path must live under `<workspace_root>/brain/`.
//   2. The resolved path's extension must be `.md`.
//   3. Relative paths must begin with `brain/` and may not contain `..`.
//
// This deliberately allows both `brain/bookmarks/specs/*.md` and
// `brain/tasks/specs/*.md`, plus future brain subtrees.

// `BRAIN_DIR`, `TASK_SPECS_DIR`, `TASK_SPECS_OPEN_DIR`,
// `TASK_SPECS_IN_PROGRESS_DIR`, `TASK_SPECS_DONE_DIR`,
// `BRAIN_SPEC_APPROVAL_NOTE_PREFIX`, `TASK_SPEC_LIFECYCLE_DIRS`, and the
// brain-spec reconciliation + chat-spec lifecycle move planning + the
// spec-archive planning cluster (`reconciliation_spec_link`,
// `plan_brain_spec_approval`, `feature_policy_requires_spec`,
// `grant_reconciled_spec_approval`, `reconcile_brain_spec_approvals`,
// `BrainSpecApprovalPlan`, `bootstrap_task_spec_layout`,
// `normalize_rel_path`, `plan_chat_spec_lifecycle_move`,
// `move_approved_chat_spec_if_needed`, `ArchiveSpecPlan`,
// `ArchiveOutcome`, `ArchiveSkipReason`, `ChatApprovalMovePlan`,
// `plan_task_spec_archive`, `resolve_archive_plan`,
// `rewrite_spec_line_in_description`, `archive_task_spec_for_done_task`)
// moved to `brain_spec_reconcile.rs` in Slice 3 (W38+ second tranche).
//
// The CLI-dispatch entry (`reconcile_brain_spec_approvals`) reaches the
// function via a non-test re-export below; the rest are in `use` form so
// `main.rs::tests` resolves them via `use super::*;` without widening
// visibility. The test-block split is planned for Slice 4
// (`tests_integration.rs` + per-module test blocks).
#[cfg(test)]
use crate::brain_spec_reconcile::plan_brain_spec_approval;
pub(crate) use crate::brain_spec_reconcile::reconcile_brain_spec_approvals;

// `output`, `read_envelope`, `api_get`, `api_get_task`,
// `authenticated_api_patch_request`, `api_client::api_patch`, `api_delete`,
// `lobster_service_token`, `add_comment`, `handle_api_result`,
// `api_status_error`, and `spec_checksum_mismatch_message` moved to
// `api_client.rs` in PR-G (W37 A3 main.rs carve).
//
// `write_state`, `list_all_active_tasks`, `task_implementer`,
// `IMPLEMENTER_DOING_CAPACITY`, `is_delivered`,
// `implementer_doing_capacity_failures`, `implementer_doing_capacity_count`,
// `comment_text`,
// `parse_lobster_state`, `workflow_for_task`, `status_rank`, `is_past`,
// `spec_failures`, `missing_spec_checksum_failures`, and `spec_is_approved`
// moved to `lobster_state.rs` in PR-I (W37 A3 main.rs carve).

// Cross-cutting integration tests live in `tests_integration.rs`; module-owned
// tests stay colocated with their production modules.
#[cfg(test)]
mod tests {
    use super::*;
    use clap::error::ErrorKind;

    #[test]
    fn cli_help_remains_available() {
        let error = match Cli::try_parse_from(["feature-task", "--help"]) {
            Ok(_) => panic!("--help should exit through clap's display-help path"),
            Err(error) => error,
        };
        assert_eq!(error.kind(), ErrorKind::DisplayHelp);
    }

    #[test]
    fn task_comments_deserialize_the_apis_camel_case_created_at() {
        // The Tasks API returns comment timestamps as `createdAt`. The
        // workflow's QA-verdict guard compares a comment's timestamp against
        // the approval's `approved_at` and skips any comment whose timestamp
        // is missing, so a missing serde mapping silently disables every
        // verdict comment instead of just one field.
        let raw = r#"{
            "id": "75032fad-1b5d-4409-af5f-c803166b7933",
            "title": "Bound Tasks API analytics reads",
            "status": "doing",
            "comments": [
                {
                    "id": "c1",
                    "author": "Ash",
                    "text": "[qa-agent-verified] AC1-AC5 verified.",
                    "createdAt": "2026-10-27T15:17:54.008Z"
                }
            ]
        }"#;
        let task: Task = serde_json::from_str(raw).expect("task payload should deserialize");
        assert_eq!(
            task.comments[0].created_at.as_deref(),
            Some("2026-10-27T15:17:54.008Z")
        );
    }
}
