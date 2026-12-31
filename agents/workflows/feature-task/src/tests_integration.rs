//! Cross-cutting integration tests for the feature-task workflow.
//!
//! These tests exercise contracts spanning multiple sibling modules. They
//! moved out of `main.rs` in Slice 4 of the W38+ main.rs carve so the binary
//! entrypoint retains only CLI orchestration and shared crate types.

use serde_json::{json, Value};
use std::{fs, path::Path};

use super::*;
use crate::brain_spec_reconcile::{reconciliation_spec_link, BrainSpecApprovalPlan};
use crate::qa_evidence_drift::{DriftField, EvidenceDrift, LiveEvidence, RecordedPins};
use crate::verify_delivery::{
    invalidate_stale_qa_approval, pending_override_request, plan_qa_invalidation,
};
use tempfile::tempdir;

fn fixture(name: &str) -> String {
    fs::read_to_string(Path::new("fixtures").join(name))
        .or_else(|_| {
            fs::read_to_string(Path::new("agents/workflows/feature-task/fixtures").join(name))
        })
        .unwrap()
}

#[test]
fn parses_product_spec_link() {
    let spec = product_spec_parsing::parse_product_spec_ref(&fixture("task_full.md")).unwrap();
    assert_eq!(
        spec.path,
        "brain/bookmarks/specs/feature-factory-v2-2026-06-04.md"
    );
}

#[test]
fn detects_missing_product_spec() {
    assert!(product_spec_parsing::parse_product_spec_ref("no spec here").is_none());
}

#[test]
fn parses_only_bold_spec_line_from_description() {
    assert!(product_spec_parsing::parse_product_spec_ref(
        "Product spec: brain/bookmarks/specs/example.md"
    )
    .is_none());
    let spec =
        product_spec_parsing::parse_product_spec_ref("**Spec:** brain/bookmarks/specs/example.md")
            .unwrap();
    assert_eq!(spec.path, "brain/bookmarks/specs/example.md");
}

// ---- tech_design_waived (task f77b7a60) ----
//
// `[tech-design-not-required]` is the code-task lobster's escape hatch for
// tasks that are small enough not to warrant a full tech design. A
// non-empty reason after the tag satisfies the gate; an empty value
// (whitespace only) does not.

fn task_with_waiver_comment(text: &str) -> Task {
    Task {
        id: "task-waiver".to_string(),
        comments: vec![TaskComment {
            text: Some(text.to_string()),
            body: None,
            ..TaskComment::default()
        }],
        ..Task::default()
    }
}

#[test]
fn tech_design_waived_accepts_bare_reason() {
    let task = task_with_waiver_comment("[tech-design-not-required] trivial change");
    assert!(product_spec_parsing::tech_design_waived(&task));
}

#[test]
fn tech_design_waived_accepts_leading_whitespace() {
    let task = task_with_waiver_comment("[tech-design-not-required]    trivial config tweak");
    assert!(product_spec_parsing::tech_design_waived(&task));
}

#[test]
fn tech_design_waived_rejects_missing_reason() {
    let task = task_with_waiver_comment("[tech-design-not-required]");
    assert!(!product_spec_parsing::tech_design_waived(&task));
}

#[test]
fn tech_design_waived_rejects_whitespace_only_reason() {
    let task = task_with_waiver_comment("[tech-design-not-required]    \t  ");
    assert!(!product_spec_parsing::tech_design_waived(&task));
}

#[test]
fn tech_design_waived_rejects_unrelated_tag() {
    let task = task_with_waiver_comment("[tech-design-not-required-forever] nope");
    assert!(!product_spec_parsing::tech_design_waived(&task));
}

#[test]
fn tech_design_waived_picks_up_among_other_comments() {
    let task = Task {
        id: "task-multi".to_string(),
        comments: vec![
            TaskComment {
                text: Some("random chatter".to_string()),
                body: None,
                ..TaskComment::default()
            },
            TaskComment {
                text: Some("[tech-design-not-required] small PR — no design needed".to_string()),
                body: None,
                ..TaskComment::default()
            },
        ],
        ..Task::default()
    };
    assert!(product_spec_parsing::tech_design_waived(&task));
}

// ---- workflow_for_task (task f77b7a60) ----
//
// The lobster must write `code-task-workflow` to LobsterState.workflow
// for code tasks so feature and code task state stay distinguishable
// on re-runs.

#[test]
fn workflow_for_task_returns_code_workflow_for_code_tasks() {
    let task = Task {
        task_type: Some("code".to_string()),
        ..Task::default()
    };
    assert_eq!(
        lobster_state::workflow_for_task(&task),
        "code-task-workflow"
    );
}

#[test]
fn workflow_for_task_returns_feature_workflow_for_feature_tasks() {
    let task = Task {
        task_type: Some("feature".to_string()),
        ..Task::default()
    };
    assert_eq!(
        lobster_state::workflow_for_task(&task),
        "feature-task-workflow"
    );
}

#[test]
fn workflow_for_task_returns_feature_workflow_when_task_type_missing() {
    let task = Task {
        task_type: None,
        ..Task::default()
    };
    assert_eq!(
        lobster_state::workflow_for_task(&task),
        "feature-task-workflow"
    );
}

#[test]
fn workflow_for_task_returns_feature_workflow_for_unknown_types() {
    // Defensive: future taskType additions should default to the
    // feature-task workflow unless explicitly opted in.
    let task = Task {
        task_type: Some("research".to_string()),
        ..Task::default()
    };
    assert_eq!(
        lobster_state::workflow_for_task(&task),
        "feature-task-workflow"
    );
}

// ---- AC evidence parsing (task 6e70deb8) ----
//
// Task 44f5ed65 covers the seven tech_design_approved tests above:
//   AC1 (accept rationale after true):
//     tech_design_approved_accepts_bare_true
//     tech_design_approved_accepts_rationale_after_true
//     tech_design_approved_accepts_uppercase_true
//     tech_design_approved_accepts_leading_whitespace
//   AC2 (reject false / missing value / unrelated token):
//     tech_design_approved_rejects_false
//     tech_design_approved_rejects_missing_value
//     tech_design_approved_rejects_unrelated_token
//   AC3 (Rust unit tests cover both accept and reject cases):
//     all seven tests above.
//

#[test]
fn resolves_product_specs_relative_to_workspace_root() {
    let repo = tempdir().unwrap();
    let workspace = tempdir().unwrap();
    assert_eq!(
        product_spec_parsing::resolve_product_spec_path(
            "brain/tasks/specs/example.md",
            repo.path(),
            workspace.path()
        ),
        workspace.path().join("brain/tasks/specs/example.md")
    );

    assert_eq!(
        product_spec_parsing::resolve_product_spec_path(
            "docs/spec.md",
            repo.path(),
            workspace.path()
        ),
        repo.path().join("docs/spec.md")
    );

    let absolute = workspace.path().join("brain/tasks/specs/example.md");
    assert_eq!(
        product_spec_parsing::resolve_product_spec_path(
            absolute.to_str().unwrap(),
            repo.path(),
            workspace.path()
        ),
        absolute
    );
}

#[test]
fn validates_existing_product_spec_under_workspace_root() {
    let repo = tempdir().unwrap();
    let workspace = tempdir().unwrap();
    let spec_path = workspace.path().join("brain/tasks/specs/example.md");
    fs::create_dir_all(spec_path.parent().unwrap()).unwrap();
    fs::write(
        &spec_path,
        "- [x] **Approved by Tom**\n\n## Acceptance Criteria\n- [ ] Implementation-ready criteria",
    )
    .unwrap();

    let task = Task {
            description: Some(
                "**Spec:** brain/tasks/specs/example.md\n\n## Acceptance Criteria\n- [ ] Build it\n\n## Implementer Workstream\n- [ ] Build it"
                    .to_string(),
            ),
            approvals: vec![approval_row("spec", "approved")],
            ..Task::default()
        };

    assert!(lobster_state::spec_failures(&task, repo.path(), workspace.path()).is_empty());
    assert!(!repo.path().join("brain/tasks/specs/example.md").exists());
}

#[test]
fn computes_deterministic_compact_spec_checksum() {
    let acs = vec![
        "AC2: Build the second thing".to_string(),
        "AC1: Build the first thing".to_string(),
    ];
    let checksum = product_spec_parsing::acceptance_criteria_checksum(&acs);

    assert_eq!(
        checksum,
        product_spec_parsing::acceptance_criteria_checksum(&acs)
    );
    assert_eq!(
            product_spec_parsing::canonical_json_bytes(&json!({
                "z": "last",
                "acceptanceCriteria": acs,
                "a": { "second": 2, "first": 1 }
            })),
            br#"{"a":{"first":1,"second":2},"acceptanceCriteria":["AC2: Build the second thing","AC1: Build the first thing"],"z":"last"}"#
        );
}

#[test]
fn legacy_approval_marker_is_not_an_acceptance_criterion() {
    let with_marker = "- [x] **Approved by Tom**\n\n## Acceptance Criteria\n- [ ] AC1: Build it";
    let without_marker = "## Acceptance Criteria\n- [ ] AC1: Build it";

    assert_eq!(
        product_spec_parsing::acceptance_criteria_text(with_marker),
        product_spec_parsing::acceptance_criteria_text(without_marker)
    );
}

#[test]
fn spec_checksum_guard_allows_unchanged_acceptance_criteria() {
    let mut task = Task {
        id: "task-no-drift".to_string(),
        description: Some("## Acceptance Criteria\n- [ ] AC1: Build it".to_string()),
        ..Task::default()
    };
    task.spec_checksum = Some(product_spec_parsing::spec_checksum(&task));

    assert!(product_spec_parsing::spec_checksum_failures(&task).is_empty());
}

#[test]
fn spec_checksum_guard_blocks_drift_after_approval() {
    let approved_task = Task {
        id: "task-drift".to_string(),
        description: Some("## Acceptance Criteria\n- [ ] AC1: Build it".to_string()),
        ..Task::default()
    };
    let changed_task = Task {
        id: "task-drift".to_string(),
        description: Some(
            "## Acceptance Criteria\n- [ ] AC1: Build it\n- [ ] AC2: Also build this".to_string(),
        ),
        spec_checksum: Some(product_spec_parsing::spec_checksum(&approved_task)),
        ..Task::default()
    };

    let failures = product_spec_parsing::spec_checksum_failures(&changed_task);
    assert_eq!(failures.len(), 1);
    assert!(failures[0].contains("Spec drift detected"));
    assert!(failures[0].contains("AC checksum changed since last approval"));
    assert!(failures[0].contains("task-drift"));
}

#[test]
fn spec_approval_transition_stores_current_checksum() {
    let task = Task {
        description: Some("## Acceptance Criteria\n- [ ] AC1: Build it".to_string()),
        ..Task::default()
    };
    let mut patch = json!({"status": "ready"});
    patch["specChecksum"] = Value::String(product_spec_parsing::spec_checksum(&task));

    assert_eq!(patch["status"], "ready");
    assert_eq!(
        patch["specChecksum"].as_str().unwrap(),
        product_spec_parsing::spec_checksum(&task)
    );
}

#[test]
fn implementer_capacity_allows_other_ready_and_acceptance_tasks() {
    let tasks = vec![
        Task {
            id: "other-ready".to_string(),
            status: "ready".to_string(),
            assignee: Some("Rowan".to_string()),
            ..Task::default()
        },
        Task {
            id: "other-acceptance".to_string(),
            status: "acceptance".to_string(),
            assignee: Some("Rowan".to_string()),
            ..Task::default()
        },
    ];

    assert!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan")
            .is_empty()
    );
}

#[test]
fn implementer_capacity_allows_single_existing_doing_task() {
    // Capacity is 2, so one existing `doing` task for the implementer
    // still leaves room for the current task.
    let tasks = vec![Task {
        id: "other-doing".to_string(),
        status: "doing".to_string(),
        assignee: Some("Rowan".to_string()),
        ..Task::default()
    }];

    assert!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan")
            .is_empty()
    );
}

#[test]
fn implementer_capacity_blocks_at_two_existing_doing_tasks() {
    let tasks = vec![
        Task {
            id: "other-doing-1".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            ..Task::default()
        },
        Task {
            id: "other-doing-2".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            ..Task::default()
        },
    ];

    assert_eq!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan"),
        vec!["Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2).".to_string()]
    );
}

/// Was `implementer_capacity_ignores_assigned_tasks_actioned_by_other_attention_owners`
/// — the name states the rule this change removes, so it was renamed when the
/// test was updated to the new counted-set rule (AC2).
#[test]
fn implementer_capacity_counts_undelivered_tasks_whose_attention_head_is_another_person() {
    // The attention stack is a ROUTING stack, not a statement of who still
    // holds implementation work (task `0d017d05` AC1): an UNDELIVERED
    // `doing` task consumes a slot even when its attention head names
    // somebody else.
    let tasks = vec![
        Task {
            id: "other-doing-1".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            attention_owners: vec!["Quinn".to_string(), "Tom".to_string()],
            ..Task::default()
        },
        Task {
            id: "other-doing-2".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            attention_owners: vec!["Ash".to_string(), "Rowan".to_string()],
            ..Task::default()
        },
    ];

    assert_eq!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan"),
        vec!["Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2).".to_string()]
    );
}

#[test]
fn implementer_capacity_counts_undelivered_tasks_regardless_of_attention_head() {
    let tasks = vec![
        Task {
            id: "other-doing-1".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            attention_owners: vec!["Rowan".to_string(), "Ash".to_string(), "Rowan".to_string()],
            ..Task::default()
        },
        Task {
            id: "other-doing-2".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            attention_owners: vec!["rowan".to_string(), "Tom".to_string()],
            ..Task::default()
        },
    ];

    assert_eq!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan"),
        vec!["Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2).".to_string()]
    );
}

#[test]
fn implementer_capacity_does_not_count_delivered_doing_tasks() {
    // A `doing` task that has delivered has left implementation and consumes
    // no slot, whoever its attention row names (task `0d017d05` AC1).
    let tasks = vec![
        Task {
            id: "delivered-1".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            attention_owners: vec!["Rowan".to_string()],
            comments: vec![TaskComment {
                text: Some(
                    "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1300"
                        .to_string(),
                ),
                ..TaskComment::default()
            }],
            ..Task::default()
        },
        Task {
            id: "delivered-2".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            comments: vec![TaskComment {
                text: Some(
                    "[rowan-prs] https://github.com/Stoffer-Industries/sindustries/pull/1302".to_string(),
                ),
                ..TaskComment::default()
            }],
            ..Task::default()
        },
    ];

    assert!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan")
            .is_empty()
    );
}

#[test]
fn implementer_capacity_allows_dependency_blocked_doing_task() {
    // A task in `doing` that is blocked by an unresolved dependency
    // is not actually consuming the implementer's capacity — it is stuck waiting
    // on another task. The capacity check should treat it the same
    // as a non-`doing` task (Tom: 2026-07-01 — "needs to be taken
    // into account for all states").
    let tasks = vec![Task {
        id: "other-doing".to_string(),
        status: "doing".to_string(),
        assignee: Some("Rowan".to_string()),
        dependency_blocked: true,
        ..Task::default()
    }];

    assert!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan")
            .is_empty()
    );
}

#[test]
fn implementer_capacity_manual_blocked_doing_task_does_not_count() {
    // Sanity: manual block continues to free capacity (existing
    // behaviour). A manually-blocked `doing` task plus one
    // unblocked `doing` task is only 1 counted task against the
    // capacity of 2, so it should not block. This pins down that
    // the `!blocked` / `!dependency_blocked` checks did not weaken
    // when capacity moved from 1 to 2.
    let tasks = vec![
        Task {
            id: "manual-blocked".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            blocked: true,
            ..Task::default()
        },
        Task {
            id: "actually-progressing".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            ..Task::default()
        },
    ];

    assert!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan")
            .is_empty()
    );
}

#[test]
fn implementer_capacity_manual_blocked_does_not_free_a_slot_past_limit() {
    // Two unblocked `doing` tasks plus one manually-blocked `doing`
    // task should still block: the manual-blocked task correctly
    // does not count, but the two unblocked ones already hit the
    // capacity of 2.
    let tasks = vec![
        Task {
            id: "manual-blocked".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            blocked: true,
            ..Task::default()
        },
        Task {
            id: "actually-progressing-1".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            ..Task::default()
        },
        Task {
            id: "actually-progressing-2".to_string(),
            status: "doing".to_string(),
            assignee: Some("Rowan".to_string()),
            ..Task::default()
        },
    ];

    assert_eq!(
        lobster_state::implementer_doing_capacity_failures(&tasks, "current-task", "Rowan"),
        vec!["Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2).".to_string()]
    );
}

#[test]
fn parses_multiple_workstreams() {
    let streams = product_spec_parsing::parse_workstreams(&fixture("task_full.md"));
    assert_eq!(streams.len(), 2);
    assert_eq!(streams[0].owner, "Rowan");
    assert_eq!(streams[1].owner, "Quinn");
}

#[test]
fn parses_bold_workstreams_section_with_owner_blocks() {
    let text = r#"**Workstreams**
- Owner: Implementer
  Repo: Stoffer-Industries/sindustries
  Branch: task-456c92a8-depends-on
  Worktree: ~/workspaces/rowan/sindustries
  PR: (pending)
  Scope: Build it
  ACs: AC1
  Status: open

- Owner: Quinn
  Scope: .openclaw handoff
  Status: open

**Type:** feature
"#;
    let streams = product_spec_parsing::parse_workstreams(text);
    assert_eq!(streams.len(), 2);
    assert_eq!(streams[0].owner, "Implementer");
    assert!(streams[0].body.contains("task-456c92a8-depends-on"));
    assert_eq!(streams[1].owner, "Quinn");
}

#[test]
fn parses_bold_workstreams_section_with_owner_at_end_of_bullet() {
    // Real-world format: 782d778e / 1945f8a2 / 5e35dc25 / de19b186 /
    // 94d5e4fc / 4f046565 / b2f62c36 all shipped with this shape, and the
    // old `- Owner: <name>`-prefix-only regex returned zero workstreams
    // for every one of them (2026-08-21/22 incidents).
    let text = r#"**Workstreams**
- **WS1 — Platform artifacts** (`infra/cloud/`): Fly.io app specs. — Owner: Rowan; Status: doing (AC1)
- **WS2 — Cloud data environment** (`infra/cloud/scripts/`): provision Postgres. — Owner: Rowan; Status: doing (AC2)

**Type:** feature
"#;
    let streams = product_spec_parsing::parse_workstreams(text);
    assert_eq!(streams.len(), 2);
    assert_eq!(streams[0].owner, "Rowan");
    assert!(streams[0].body.contains("WS1"));
    assert_eq!(streams[1].owner, "Rowan");
    assert!(streams[1].body.contains("WS2"));
}

#[test]
fn parses_bold_workstreams_bullets_with_no_owner_tag_at_all() {
    // b2f62c36's original bullets had no `Owner:` tag anywhere — bullets
    // are scoped by workstream number, not by owner name. Must default
    // to "Implementer" per bullet rather than returning empty.
    let text = r#"**Workstreams**
- **WS1 — Platform and deployment artifacts** (`infra/cloud/`): Fly.io app specs, Dockerfiles. (AC1)
- **WS2 — Cloud data environment** (`infra/cloud/scripts/`): Postgres and Redis. (AC2)
- **WS3 — Health checks** (`.github/workflows/`): healthz endpoints. (AC3)
"#;
    let streams = product_spec_parsing::parse_workstreams(text);
    assert_eq!(streams.len(), 3);
    assert!(streams.iter().all(|s| s.owner == "Implementer"));
    assert!(streams[2].body.contains("WS3"));
}

#[test]
fn parses_generic_workstreams_heading_with_bulleted_items() {
    // A bare "## Workstreams" heading (no ": Owner" suffix, unlike the
    // legacy "## Workstream: Rowan" shape) introduces a bulleted list —
    // previously collapsed into a single bogus workstream with owner "s"
    // (from stripping "Workstream" out of "Workstreams").
    let text = r#"## Workstreams

- **WS1 — Platform artifacts**: Fly.io app specs. — Owner: Rowan; Status: doing (AC1)
- **WS2 — Cloud data environment**: Postgres and Redis. (AC2)

## Type
feature
"#;
    let streams = product_spec_parsing::parse_workstreams(text);
    assert_eq!(streams.len(), 2);
    assert_eq!(streams[0].owner, "Rowan");
    assert_eq!(streams[1].owner, "Implementer");
}

#[test]
fn spec_failures_do_not_hide_valid_bold_workstreams() {
    let repo = tempdir().unwrap();
    let workspace = tempdir().unwrap();
    let task = Task {
        description: Some(
            r#"## Acceptance Criteria
- [ ] AC1: Build it

**Workstreams**
- Owner: Implementer
  Repo: Stoffer-Industries/sindustries
  Branch: task-456c92a8-depends-on
  Status: open
"#
            .to_string(),
        ),
        ..Task::default()
    };
    let failures = lobster_state::spec_failures(&task, repo.path(), workspace.path());
    assert!(failures.contains(&"Task description must include a **Spec:** line".to_string()));
    assert!(
        !failures
            .iter()
            .any(|failure| failure.contains("workstreams")),
        "unexpected workstream failure: {failures:?}"
    );
}

#[test]
fn extracts_multiple_implementer_pr_urls() {
    let task = Task {
            comments: vec![TaskComment { text: Some("[rowan-prs]\nhttps://github.com/Stoffer-Industries/sindustries/pull/1\nhttps://github.com/Stoffer-Industries/sindustries/pull/2".to_string()), body: None, ..TaskComment::default() }],
            ..Task::default()
        };
    assert_eq!(product_spec_parsing::implementer_pr_urls(&task).len(), 2);
}

#[test]
fn latest_implementer_pr_urls_prefers_correcting_comment_over_pr_number() {
    // Regression for task 30251df0: two [implementer-prs] comments both
    // named the abandoned duplicate #455 first, then a correcting
    // comment named only the actually-merged #454 (lower PR number,
    // opened first from the same branch). `implementer_pr_urls` keeps
    // both forever (full historical union); `latest_implementer_pr_urls`
    // must resolve to only the correction.
    let url_455 = "https://github.com/Stoffer-Industries/sindustries/pull/455";
    let url_454 = "https://github.com/Stoffer-Industries/sindustries/pull/454";
    let task = Task {
            comments: vec![
                TaskComment {
                    text: Some(format!("[implementer-prs] {url_455}")),
                    body: None,
                    ..TaskComment::default()
                },
                TaskComment {
                    text: Some(format!("[implementer-prs] {url_455}")),
                    body: None,
                    ..TaskComment::default()
                },
                TaskComment {
                    text: Some(format!(
                        "[implementer-prs] {url_454}\n\nCorrecting the earlier comments that referenced the closed-unmerged PR #455."
                    )),
                    body: None,
                    ..TaskComment::default()
                },
            ],
            ..Task::default()
        };
    assert_eq!(
        product_spec_parsing::implementer_pr_urls(&task),
        vec![url_455.to_string(), url_454.to_string()]
    );
    assert_eq!(
        product_spec_parsing::latest_implementer_pr_urls(&task),
        vec![url_454.to_string()]
    );
}

#[test]
fn latest_implementer_pr_urls_returns_all_urls_from_a_multi_workstream_comment() {
    let task = Task {
            comments: vec![TaskComment {
                text: Some("[implementer-prs] https://github.com/foo/bar/pull/1 https://github.com/foo/bar/pull/2".to_string()),
                body: None,
                ..TaskComment::default()
            }],
            ..Task::default()
        };
    assert_eq!(
        product_spec_parsing::latest_implementer_pr_urls(&task),
        vec![
            "https://github.com/foo/bar/pull/1".to_string(),
            "https://github.com/foo/bar/pull/2".to_string(),
        ]
    );
}

#[test]
fn latest_implementer_pr_urls_honors_recency_across_legacy_rowan_prs_alias() {
    // A later [rowan-prs] comment must still supersede an earlier
    // [implementer-prs] one — recency, not which tag was used, decides.
    let old_url = "https://github.com/Stoffer-Industries/sindustries/pull/1";
    let new_url = "https://github.com/Stoffer-Industries/sindustries/pull/2";
    let task = Task {
        comments: vec![
            TaskComment {
                text: Some(format!("[implementer-prs] {old_url}")),
                body: None,
                ..TaskComment::default()
            },
            TaskComment {
                text: Some(format!("[rowan-prs] {new_url}")),
                body: None,
                ..TaskComment::default()
            },
        ],
        ..Task::default()
    };
    assert_eq!(
        product_spec_parsing::latest_implementer_pr_urls(&task),
        vec![new_url.to_string()]
    );
}

#[test]
fn latest_implementer_pr_urls_returns_empty_when_no_tagged_comments() {
    let task = Task {
        comments: vec![TaskComment {
            text: Some("just a status update, no tag".to_string()),
            body: None,
            ..TaskComment::default()
        }],
        ..Task::default()
    };
    assert_eq!(
        product_spec_parsing::latest_implementer_pr_urls(&task),
        Vec::<String>::new()
    );
}

#[test]
fn active_implementer_pr_urls_skip_merged_prs() {
    let task = Task {
        comments: vec![
            TaskComment {
                text: Some(
                    "[rowan-prs]\nhttps://github.com/Stoffer-Industries/sindustries/pull/120"
                        .to_string(),
                ),
                body: None,
                ..TaskComment::default()
            },
            TaskComment {
                text: Some(
                    "[rowan-prs]\nhttps://github.com/Stoffer-Industries/sindustries/pull/128"
                        .to_string(),
                ),
                body: None,
                ..TaskComment::default()
            },
        ],
        ..Task::default()
    };
    let active = product_spec_parsing::implementer_active_pr_urls_with(&task, |url| {
        if url.ends_with("/120") {
            Ok(pr_gates::ReviewState::Merged)
        } else {
            Ok(pr_gates::ReviewState::Approved)
        }
    });
    assert_eq!(
        active,
        vec!["https://github.com/Stoffer-Industries/sindustries/pull/128".to_string()]
    );
}

// --- brain spec approval reconciliation ---
const OPEN_SPEC_PATH: &str = "brain/tasks/specs/open/reconcile-me.md";
const CHECKED_SPEC: &str = "# Spec\n\n- [x] **Approved by Tom**\n";
const UNCHECKED_SPEC: &str = "# Spec\n\n- [ ] **Approved by Tom**\n";

fn linked_approval_task(task_type: &str, approvals: Vec<TaskApproval>) -> Task {
    Task {
        id: format!("{task_type}-task"),
        task_type: Some(task_type.to_string()),
        description: Some(format!("**Spec:** {OPEN_SPEC_PATH}")),
        approvals,
        ..Task::default()
    }
}

#[test]
fn checked_open_task_spec_plans_structured_spec_grant() {
    let tasks = vec![linked_approval_task("feature", vec![])];
    assert_eq!(
        plan_brain_spec_approval(OPEN_SPEC_PATH, CHECKED_SPEC, &tasks),
        BrainSpecApprovalPlan::Grant {
            task_id: "feature-task".to_string()
        }
    );
}

#[test]
fn unchecked_open_task_spec_never_plans_grant() {
    let tasks = vec![linked_approval_task("feature", vec![])];
    assert_eq!(
        plan_brain_spec_approval(OPEN_SPEC_PATH, UNCHECKED_SPEC, &tasks),
        BrainSpecApprovalPlan::Unchecked
    );
}

#[test]
fn already_approved_open_task_spec_is_idempotent() {
    let tasks = vec![linked_approval_task(
        "feature",
        vec![approval_row("spec", "approved")],
    )];
    assert_eq!(
        plan_brain_spec_approval(OPEN_SPEC_PATH, CHECKED_SPEC, &tasks),
        BrainSpecApprovalPlan::AlreadyApproved {
            task_id: "feature-task".to_string()
        }
    );
}

#[test]
fn checked_open_task_spec_without_link_fails_closed() {
    assert_eq!(
        plan_brain_spec_approval(OPEN_SPEC_PATH, CHECKED_SPEC, &[]),
        BrainSpecApprovalPlan::MissingLink
    );
}

#[test]
fn checked_open_task_spec_does_not_target_code_tasks() {
    let tasks = vec![linked_approval_task("code", vec![])];
    assert_eq!(
        plan_brain_spec_approval(OPEN_SPEC_PATH, CHECKED_SPEC, &tasks),
        BrainSpecApprovalPlan::MissingLink
    );
}

#[test]
fn revoked_api_spec_approval_is_not_regranted_from_stale_checkbox() {
    let tasks = vec![linked_approval_task(
        "feature",
        vec![approval_row("spec", "revoked")],
    )];
    assert_eq!(
        plan_brain_spec_approval(OPEN_SPEC_PATH, CHECKED_SPEC, &tasks),
        BrainSpecApprovalPlan::Revoked {
            task_id: "feature-task".to_string()
        }
    );
}

#[test]
fn duplicate_task_spec_links_are_rejected_as_malformed() {
    let task = Task {
        task_type: Some("feature".to_string()),
        description: Some(format!(
            "**Spec:** {OPEN_SPEC_PATH}\n**Spec:** brain/tasks/specs/open/other.md"
        )),
        ..Task::default()
    };
    assert!(reconciliation_spec_link(&task).is_none());
    assert_eq!(
        plan_brain_spec_approval(OPEN_SPEC_PATH, CHECKED_SPEC, &[task]),
        BrainSpecApprovalPlan::MissingLink
    );
}

// --- structured approval gates ---
fn approval_row(kind: &str, state: &str) -> TaskApproval {
    TaskApproval {
        approval_type: kind.into(),
        state: state.into(),
        ..Default::default()
    }
}
#[test]
fn structured_approval_rows_are_the_only_gate_source() {
    let approved = Task {
        approvals: vec![
            approval_row("spec", "approved"),
            approval_row("tech_design", "approved"),
            approval_row("accepted", "approved"),
        ],
        ..Default::default()
    };
    assert!(lobster_state::spec_is_approved(&approved));
    assert!(product_spec_parsing::tech_design_approved_structured(
        &approved
    ));
    assert!(task_approvals::accepted_structured(&approved));
    let legacy = Task {
        description: Some("- [x] **Approved by Tom**".into()),
        comments: vec![TaskComment {
            text: Some("[tech-design-approved] true [qa-ac-verified] true".into()),
            body: None,
            ..TaskComment::default()
        }],
        ..Default::default()
    };
    assert!(!lobster_state::spec_is_approved(&legacy));
    assert!(!product_spec_parsing::tech_design_approved_structured(
        &legacy
    ));
    assert!(!task_approvals::accepted_structured(&legacy));
    let revoked = Task {
        approvals: vec![
            approval_row("spec", "revoked"),
            approval_row("tech_design", "revoked"),
            approval_row("accepted", "revoked"),
        ],
        ..legacy
    };
    assert!(!lobster_state::spec_is_approved(&revoked));
    assert!(!product_spec_parsing::tech_design_approved_structured(
        &revoked
    ));
    assert!(!task_approvals::accepted_structured(&revoked));
}

// ---- post_merge stage-handler tests moved to `post_merge.rs` (W37 A3 PR-C) ----

#[test]
fn implementer_pr_urls_preserve_merged_prs_for_delivery() {
    let merged_url = "https://github.com/Stoffer-Industries/sindustries/pull/161";
    let open_url = "https://github.com/Stoffer-Industries/sindustries/pull/164";
    let task = Task {
        comments: vec![TaskComment {
            text: Some(format!("[rowan-prs] {merged_url} {open_url}")),
            body: None,
            ..TaskComment::default()
        }],
        ..Task::default()
    };

    assert_eq!(
        product_spec_parsing::implementer_pr_urls(&task),
        vec![merged_url, open_url]
    );
    assert_eq!(
        product_spec_parsing::implementer_active_pr_urls_with(&task, |url| {
            if url == merged_url {
                Ok(pr_gates::ReviewState::Merged)
            } else {
                Ok(pr_gates::ReviewState::Approved)
            }
        }),
        vec![open_url]
    );
}

// ---- feedback_aggregate review-failure helper moved to
//      feedback_aggregate.rs in PR-B (W37 A3 main.rs carve) ----

// ---- manual block guard (task 593ee264) ----

fn blocked_task() -> Task {
    Task {
        id: "task-blocked".to_string(),
        status: "doing".to_string(),
        blocked: true,
        ..Task::default()
    }
}

fn unblocked_task() -> Task {
    Task {
        id: "task-unblocked".to_string(),
        status: "doing".to_string(),
        blocked: false,
        ..Task::default()
    }
}

#[test]
fn manual_block_failures_returns_empty_when_unblocked() {
    let task = unblocked_task();
    assert!(brain_spec_lifecycle::manual_block_failures(&task).is_empty());
}

#[test]
fn manual_block_failures_returns_message_when_blocked() {
    let task = blocked_task();
    let failures = brain_spec_lifecycle::manual_block_failures(&task);
    assert_eq!(failures.len(), 1);
    assert!(failures[0].contains("blocked: true"));
    assert!(failures[0].contains("dependencyBlocked"));
}

#[test]
fn manual_block_guard_does_not_touch_dependency_blocked() {
    let task = Task {
        id: "task-dep-blocked-only".to_string(),
        blocked: false,
        ..Task::default()
    };
    assert!(brain_spec_lifecycle::manual_block_failures(&task).is_empty());

    let task = Task {
        id: "task-manual-only".to_string(),
        blocked: true,
        ..Task::default()
    };
    let failures = brain_spec_lifecycle::manual_block_failures(&task);
    assert_eq!(failures.len(), 1);
    assert!(failures[0].contains("blocked: true"));
    assert!(failures[0].contains("dependencyBlocked"));
}

#[test]
fn manual_block_guard_message_distinguishes_manual_flag() {
    let task = blocked_task();
    let failures = brain_spec_lifecycle::manual_block_failures(&task);
    assert!(failures[0].contains("`blocked: true`"));
    assert!(failures[0].contains("`dependencyBlocked`"));
    assert!(failures[0].contains("separate"));
}

#[test]
fn manual_block_guard_skips_transition_when_blocked() {
    let args = StageArgs {
        base_url: "http://example.invalid".to_string(),
        repo: PathBuf::from("."),
        workspace_root: None,
        dry_run: true,
    };
    let env = Envelope {
        criteria_met: true,
        already_past: false,
        action_taken: String::new(),
        task: blocked_task(),
        lobster_state: LobsterState::default(),
        failures: Vec::new(),
    };
    let failures = brain_spec_lifecycle::manual_block_failures(&env.task);
    let result = brain_spec_lifecycle::block_with_manual_block(
        &args,
        env,
        "ready_checks",
        failures,
        "[feature-task-blocked]",
    )
    .expect("block_with_manual_block should not error in dry-run");
    assert!(!result.criteria_met);
    assert_eq!(result.action_taken, "ready_checks_blocked");
    assert_eq!(result.failures.len(), 1);
    assert!(result.failures[0].contains("blocked: true"));
}

#[test]
fn manual_block_guard_allows_unblocked_task_to_continue() {
    let args = StageArgs {
        base_url: "http://example.invalid".to_string(),
        repo: PathBuf::from("."),
        workspace_root: None,
        dry_run: true,
    };
    let env = Envelope {
        criteria_met: true,
        already_past: false,
        action_taken: String::new(),
        task: unblocked_task(),
        lobster_state: LobsterState::default(),
        failures: Vec::new(),
    };
    let result = brain_spec_lifecycle::block_with_manual_block(
        &args,
        env,
        "ready_checks",
        Vec::new(),
        "[feature-task-blocked]",
    )
    .unwrap();
    assert!(!result.criteria_met);
    assert_eq!(result.action_taken, "ready_checks_blocked");
    assert!(result.failures.is_empty());
}

// ---- unchecked_task_ac_labels / ac_labels_in_pr_body / ac_labels_needing_new_pr ----

// ---- block_on_spec_drift_fluid ----

// ---- source-of-truth handling (AC5) ----

// ---- AC4 helpers ----

// ---- plan_task_spec_archive ----

// ---- rewrite_spec_line_in_description ----

// ---- AC4 resync orchestrator ----

// ---- Post-merge worktree cleanup (feature task ba116063) ----
// Tests moved to `git_worktree.rs` (W37 A3 main.rs carve, PR-H).

// ---- clippy evidence gate helpers (task 55c98158) ----

// The AC1 of task f6a4d56a ("Add Ash: QA-verifier gate") test group
// moved to `task_approvals::tests` in PR-D (W37 A3 main.rs carve).
// `task_approvals::qa_agent_verified`, `accepted_structured`,
// `accepted_structured_failures`, and `verify_delivery::qa_agent_verified_failures`
// are exercised in their respective module-local test blocks. The
// cross-stage integration tests above (e.g.
// `structured_approval_rows_are_the_only_gate_source`) reference the
// new module via `crate::task_approvals::*` paths per the W36 carve
// convention.

// ---- AC4 of task ad8346ee: end-to-end reproduction of incident 39667e62 ----
//
// Task 39667e62: Ash granted the structured `qa_agent` approval on PR #803
// against a head carrying valid AC evidence. The PR body was then blanked to
// `"test body update"`, the code was merged anyway, and the task sat in
// `doing` for ~10 days with QA still green because nothing ever compared the
// granted approval against what the PR had become.
//
// The reproduction walks that whole sequence through the *real* predicates —
// the same `ac_section_digest` the attestation mints from, the same drift
// detector, the same `qa_agent_verified` gate — so it fails if any link in
// the chain regresses. Only the two network calls (fetching the PR body and
// revoking through the API) are stubbed, because they are the transport, not
// the behaviour under test.

/// PR body as it stood when Ash approved it: real AC text, real evidence.
const PR_BODY_AT_APPROVAL: &str = "\
## Summary
Gate the qa_agent approval on live AC evidence.

## Acceptance Criteria
- [x] AC1: Uncaught browser exceptions are exported to Grafana (testID: gymtrack vitest > telemetry)
- [x] AC2: Telemetry never includes credentials (testID: redaction suite)

## Test plan
- [x] pnpm vitest run apps/gymtrack
";

/// The post-incident body. Note the head SHA is deliberately *not*
/// modelled as moving: a body edit does not change the code, and that is
/// exactly why a SHA-only pin would have missed this.
const PR_BODY_AFTER_INCIDENT: &str = "test body update";

const ATTESTED_PR_NUMBER: i64 = 803;

fn approved_qa_task(head_sha: &str, ac_digest: &str) -> Task {
    Task {
        id: "39667e62-0000-4000-8000-000000000000".to_string(),
        status: "doing".to_string(),
        assignee: Some("Rowan".to_string()),
        approvals: vec![TaskApproval {
            approval_type: "qa_agent".to_string(),
            state: "approved".to_string(),
            owner: Some("Ash".to_string()),
            verified_pr_number: Some(ATTESTED_PR_NUMBER),
            verified_pr_head_sha: Some(head_sha.to_string()),
            verified_ac_section_digest: Some(ac_digest.to_string()),
            ..TaskApproval::default()
        }],
        ..Task::default()
    }
}

#[test]
fn blanking_the_ac_section_after_qa_approval_invalidates_and_routes_the_task() {
    use crate::qa_evidence_drift::{detect_drift, EvidenceDrift, LiveEvidence, RecordedPins};

    let head_sha = "deb991e0739fedf0e6952643cad05bdafec54b37";

    // --- Before the incident: the grant is honest, so the gate passes. ---
    let task = approved_qa_task(head_sha, &qa_evidence_attest::ac_section_digest(PR_BODY_AT_APPROVAL));
    assert!(
        task_approvals::qa_agent_verified(&task),
        "precondition: the qa_agent gate must be satisfied while the body still \
         carries the evidence that was verified"
    );

    // --- The incident: the body is blanked. No code moves. ---
    let live_after = LiveEvidence {
        pr_number: ATTESTED_PR_NUMBER,
        head_sha: head_sha.to_string(),
        ac_section_digest: qa_evidence_attest::ac_section_digest(PR_BODY_AFTER_INCIDENT),
    };
    let drift = detect_drift(
        &RecordedPins::from_task(&task).expect("an approved grant carries pins"),
        &live_after,
    );
    assert_eq!(
        drift,
        EvidenceDrift::Drifted(vec![crate::qa_evidence_drift::DriftField::AcSectionDigest]),
        "a body-only edit must invalidate even though the head SHA is unchanged — \
         this is the assertion a SHA-only pin (literal AC2) would fail"
    );

    // --- AC4's second half: the task must not stay parked with no signal. ---
    // After the revoke the row is no longer `approved`, so the gate fails
    // closed and produces a visible blocking failure naming the assignee —
    // rather than the ~10-day silent stall that created this task.
    let mut revoked = approved_qa_task(head_sha, "digest-of-real-evidence");
    revoked.approvals[0].state = "revoked".to_string();
    assert!(!task_approvals::qa_agent_verified(&revoked));
    let gate_failures = verify_delivery::qa_agent_verified_failures(&revoked);
    assert!(
        !gate_failures.is_empty(),
        "a revoked grant must produce a blocking failure, not a silent pass"
    );

    // And the reconcile note cites the actual regression rather than a
    // generic "approval invalid" string, so the assignee can act on it.
    let reason = drift.reason();
    assert!(reason.contains("AC-evidence section digest"));
    assert!(reason.contains("changed under this approval"));

    // Idempotency: a re-run after the revoke finds no grant, so AC3 does not
    // re-revoke or re-route on every subsequent heartbeat.
    assert_eq!(RecordedPins::from_task(&revoked), None);
}

#[test]
fn an_unchanged_pr_keeps_its_qa_approval_valid() {
    use crate::qa_evidence_drift::{detect_drift, EvidenceDrift, LiveEvidence, RecordedPins};

    let head_sha = "deb991e0";
    let task = approved_qa_task(head_sha, &qa_evidence_attest::ac_section_digest(PR_BODY_AT_APPROVAL));
    let live = LiveEvidence {
        pr_number: ATTESTED_PR_NUMBER,
        head_sha: head_sha.to_string(),
        ac_section_digest: qa_evidence_attest::ac_section_digest(PR_BODY_AT_APPROVAL),
    };

    assert_eq!(
        detect_drift(&RecordedPins::from_task(&task).unwrap(), &live),
        EvidenceDrift::Current
    );
    assert!(task_approvals::qa_agent_verified(&task));
}

// ---------------------------------------------------------------------------
// AC2 — a fulfilled human override is revalidated/revoked like an attested grant
// ---------------------------------------------------------------------------
//
// Task `6e0bd691` adds a human-override path for the `qa_agent` gate: Tom
// asks for an override, the delivery workflow seals it against the task's
// live delivery PR, and the sealed row becomes a real grant with real pins.
// AC2 requires that this grant is revalidated and revoked EXACTLY like an
// Ash attestation — otherwise the override path becomes a way to keep a
// grant alive after the PR moved underneath it, which is the failure mode
// incident `39667e62` was about.
//
// The grant source is deliberately absent from every decision below: the
// invalidation path reads pins, not provenance, so an override grant and an
// attested grant must reach the same verdict from the same pins. The tests
// pin that parity rather than assuming it.

const OVERRIDE_PR_NUMBER: i64 = 1234;
const OVERRIDE_PINNED_HEAD: &str = "1111111111111111111111111111111111111111";
const OVERRIDE_PINNED_DIGEST: &str =
    "2222222222222222222222222222222222222222222222222222222222222222";
const OVERRIDE_REQUEST_ID: &str = "a1b2c3d4-0000-4000-8000-000000000003";

/// A task whose `qa_agent` row is a SEALED human override: approved, pinned
/// to a PR head and an AC-section digest, with Tom's reason recorded.
fn fulfilled_override_task() -> Task {
    let raw = fixture("qa_override_fulfilled.json");
    serde_json::from_str(&raw).expect("the fulfilled-override fixture must deserialize")
}

/// The same grant, recorded as an Ash attestation instead of an override.
///
/// Only the provenance differs — the pins, the owner and the state are
/// otherwise identical, so any difference in the verdict below is a
/// difference in how provenance is treated.
fn attested_task_with_same_pins() -> Task {
    let mut task = fulfilled_override_task();
    for approval in task.approvals.iter_mut() {
        if approval.approval_type == "qa_agent" {
            approval.qa_grant_source = Some("attested".to_string());
            approval.owner = Some("Ash".to_string());
        }
    }
    task
}

fn live_pins(pr_number: i64, head_sha: &str, ac_section_digest: &str) -> Vec<(String, LiveEvidence)> {
    vec![(
        format!("https://github.com/Stoffer-Industries/sindustries/pull/{pr_number}"),
        LiveEvidence {
            pr_number,
            head_sha: head_sha.to_string(),
            ac_section_digest: ac_section_digest.to_string(),
        },
    )]
}

#[test]
fn a_fulfilled_human_override_grant_is_read_for_revocation_like_any_other_grant() {
    let task = fulfilled_override_task();
    let pins = RecordedPins::from_task(&task)
        .expect("a granted qa_agent row must be read for revocation");
    assert_eq!(pins.pr_number, Some(OVERRIDE_PR_NUMBER));
    assert_eq!(pins.head_sha.as_deref(), Some(OVERRIDE_PINNED_HEAD));
    assert_eq!(pins.ac_section_digest.as_deref(), Some(OVERRIDE_PINNED_DIGEST));
}

#[test]
fn a_fulfilled_human_override_grant_is_invalidated_when_the_pr_head_moves() {
    let pins = RecordedPins::from_task(&fulfilled_override_task()).unwrap();
    let live = live_pins(
        OVERRIDE_PR_NUMBER,
        "9999999999999999999999999999999999999999",
        OVERRIDE_PINNED_DIGEST,
    );

    let plan = plan_qa_invalidation(&pins, &live)
        .expect("a moved PR head must plan a revocation of the override grant");
    assert_eq!(plan.drift, EvidenceDrift::Drifted(vec![DriftField::HeadSha]));
    assert_eq!(plan.matched, Some(0));
    assert!(plan.drift.is_stale());
}

#[test]
fn a_fulfilled_human_override_grant_is_invalidated_when_the_pr_body_is_rewritten() {
    // The incident shape: the body changes and the code does not, so the
    // head pin still matches and only the AC-section digest moves.
    let pins = RecordedPins::from_task(&fulfilled_override_task()).unwrap();
    let live = live_pins(
        OVERRIDE_PR_NUMBER,
        OVERRIDE_PINNED_HEAD,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );

    let plan = plan_qa_invalidation(&pins, &live)
        .expect("a rewritten AC-evidence section must plan a revocation of the override grant");
    assert_eq!(
        plan.drift,
        EvidenceDrift::Drifted(vec![DriftField::AcSectionDigest])
    );
    assert_eq!(plan.matched, Some(0));
}

#[test]
fn rewriting_the_ac_section_really_does_move_the_digest_the_grant_pinned() {
    // The case above only means something if a body edit really does move
    // the digest the workflow stores on the row. This is the same
    // normalisation the seal uses, so a body-only edit is visible to it.
    assert_ne!(
        qa_evidence_attest::ac_section_digest(PR_BODY_AT_APPROVAL),
        qa_evidence_attest::ac_section_digest(PR_BODY_AFTER_INCIDENT)
    );
}

#[test]
fn an_override_grant_is_revoked_on_exactly_the_same_drift_as_an_attested_grant() {
    // AC2 in one assertion: same pins, same verdict, regardless of how the
    // grant was earned. If this ever diverges, the override path has become
    // a way to keep a grant alive after the PR moved underneath it.
    let live = live_pins(
        OVERRIDE_PR_NUMBER,
        "9999999999999999999999999999999999999999",
        OVERRIDE_PINNED_DIGEST,
    );

    let override_plan = plan_qa_invalidation(
        &RecordedPins::from_task(&fulfilled_override_task()).unwrap(),
        &live,
    )
    .expect("the override grant must be revoked");
    let attested_plan = plan_qa_invalidation(
        &RecordedPins::from_task(&attested_task_with_same_pins()).unwrap(),
        &live,
    )
    .expect("the attested grant must be revoked");

    assert_eq!(override_plan.drift, attested_plan.drift);
    assert_eq!(override_plan.matched, attested_plan.matched);
    assert_eq!(override_plan.recovery, attested_plan.recovery);
}

#[test]
fn a_sealed_override_row_is_never_offered_for_sealing_again() {
    // The seal consumes the request id exactly once. Even if the API keeps
    // the id on the row for audit, a granted row must never be offered to
    // the sealing path again — that would overwrite the grant with a new
    // seal on every pass.
    let task = fulfilled_override_task();
    assert_eq!(
        pending_override_request(&task),
        None,
        "a sealed override grant must not be sealed again"
    );
}

#[test]
fn a_pending_override_request_is_offered_for_sealing() {
    let mut task = fulfilled_override_task();
    for approval in task.approvals.iter_mut() {
        if approval.approval_type == "qa_agent" {
            approval.state = "pending".to_string();
        }
    }
    assert_eq!(
        pending_override_request(&task),
        Some(OVERRIDE_REQUEST_ID.to_string()),
        "an outstanding request must be sealed by the next verify_delivery pass"
    );
}

/// A stub of the Tasks API that answers the requests the invalidation path
/// makes, in order, and records the request lines it was asked for.
///
/// The stub reads the whole request (headers plus the Content-Length body)
/// before answering, because the invalidation path POSTs JSON and a server
/// that answers mid-upload makes the client fail for reasons that have
/// nothing to do with the behaviour under test.
fn spawn_tasks_api_stub(responses: Vec<String>) -> (String, std::thread::JoinHandle<Vec<String>>) {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub Tasks API");
    let port = listener.local_addr().expect("local addr").port();

    let handle = std::thread::spawn(move || {
        let mut seen: Vec<String> = Vec::new();
        for body in responses {
            let (mut stream, _) = match listener.accept() {
                Ok(pair) => pair,
                Err(_) => break,
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buffer: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 1024];
            let mut header_end = 0usize;
            let mut content_length = 0usize;
            loop {
                let read = match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(count) => count,
                    Err(_) => break,
                };
                buffer.extend_from_slice(&chunk[..read]);
                if header_end == 0 {
                    let text = String::from_utf8_lossy(&buffer).to_string();
                    if let Some(position) = text.find("\r\n\r\n") {
                        header_end = position + 4;
                        for line in text[..position].lines() {
                            if let Some(value) = line.strip_prefix("Content-Length:") {
                                content_length = value.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
                if header_end > 0 && buffer.len() >= header_end + content_length {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&buffer).to_string();
            seen.push(text.lines().next().unwrap_or("").to_string());
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        }
        seen
    });

    (format!("http://127.0.0.1:{port}"), handle)
}

#[test]
fn a_drifted_override_grant_is_revoked_and_routed_back_to_the_assignee() {
    let task = fulfilled_override_task();
    let task_json = serde_json::to_string(&task).expect("the fixture task must serialise");
    let responses = vec![
        // 1. reconcile the attention stack (route first, revoke second).
        format!("{{\"data\":{task_json}}}"),
        // 2. revoke the qa_agent row.
        "{}".to_string(),
        // 3. re-read the task so the gate sees the revoked row.
        format!("{{\"data\":{task_json}}}"),
        // 4. record the invalidation as a task comment.
        "{}".to_string(),
    ];
    let (base_url, server) = spawn_tasks_api_stub(responses);

    let revoked = api_client::with_test_credential(|| {
        let args = StageArgs {
            base_url: base_url.clone(),
            dry_run: false,
            repo: Path::new(".").to_path_buf(),
            workspace_root: None,
        };
        let mut env = Envelope {
            task,
            ..Envelope::default()
        };
        invalidate_stale_qa_approval(
            &args,
            &mut env,
            &live_pins(
                OVERRIDE_PR_NUMBER,
                "9999999999999999999999999999999999999999",
                OVERRIDE_PINNED_DIGEST,
            ),
        )
    })
    .expect("the invalidation path must not fail");

    assert!(revoked, "a drifted override grant must be revoked");

    let seen = server.join().expect("the stub server thread must finish");
    assert!(
        seen.iter()
            .any(|line| line.starts_with("POST") && line.contains("attention-owners/reconcile")),
        "the task must be routed back to its assignee: {seen:?}"
    );
    assert!(
        seen.iter()
            .any(|line| line.starts_with("DELETE") && line.contains("/approvals/qa_agent")),
        "the override grant must be revoked: {seen:?}"
    );
    assert!(
        seen.iter()
            .any(|line| line.starts_with("POST") && line.contains("/comments")),
        "the invalidation must be recorded on the task: {seen:?}"
    );
}

// ---------------------------------------------------------------------------
// Doing-capacity gate over a recorded production payload
//
// Task `0d017d05`, design M1. The counted set is exercised against the REAL
// Tasks API payload shape — the rows are deserialised from a recorded,
// value-redacted production payload through the crate's own `Task` type, not
// hand-built (AC2).
//
// The recording is frozen; `scripts/record_capacity_gate_fixture.py` is the
// LIVE DETECTOR and refuses to write a fixture whose shape contradicts the
// claim the fixture makes.
// ---------------------------------------------------------------------------

/// The recorded production payload the doing-capacity gate reads.
const CAPACITY_GATE_FIXTURE: &str =
    include_str!("../fixtures/capacity_gate/doing-candidate-set.json");

/// The key set the production LIST route returns for a task row.
const CAPACITY_GATE_LIST_KEYS: [&str; 17] = [
    "archivedAt",
    "assignee",
    "attentionOwners",
    "blocked",
    "completedAt",
    "createdAt",
    "dependencyBlocked",
    "dueAt",
    "id",
    "priority",
    "status",
    "statusChangedAt",
    "tags",
    "taskType",
    "title",
    "updatedAt",
    "workflowGates",
];

/// The key set the production DETAIL route returns for a task row.
const CAPACITY_GATE_DETAIL_KEYS: [&str; 25] = [
    "approvals",
    "archivedAt",
    "assignee",
    "attentionOwnerDetails",
    "attentionOwners",
    "blocked",
    "comments",
    "completedAt",
    "createdAt",
    "dependencyBlocked",
    "dependsOn",
    "dependsOnIds",
    "description",
    "dueAt",
    "id",
    "priority",
    "specChecksum",
    "status",
    "statusChangedAt",
    "tags",
    "taskType",
    "title",
    "topAttentionOwner",
    "updatedAt",
    "workflowGates",
];

fn capacity_gate_fixture() -> Value {
    serde_json::from_str(CAPACITY_GATE_FIXTURE).expect("the recorded fixture parses")
}

fn capacity_gate_rows(fixture: &Value, key: &str) -> Vec<Task> {
    fixture[key]
        .as_array()
        .unwrap_or_else(|| panic!("the recorded fixture carries a `{key}` array"))
        .iter()
        .map(|row| {
            serde_json::from_value::<Task>(row.clone())
                .expect("a recorded row deserialises into the crate's own Task type")
        })
        .collect()
}

fn capacity_gate_claim(fixture: &Value, key: &str) -> Vec<String> {
    fixture["claim"][key]
        .as_array()
        .unwrap_or_else(|| panic!("the recording claims a `{key}` set"))
        .iter()
        .map(|value| {
            value
                .as_str()
                .expect("a claim entry is a string")
                .to_string()
        })
        .collect()
}

fn looks_like_uuid(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    parts.len() == 5
        && [8usize, 4, 4, 4, 12]
            .iter()
            .zip(parts.iter())
            .all(|(len, part)| {
                part.len() == *len && part.chars().all(|c| c.is_ascii_hexdigit())
            })
}

/// Resolve the delivery state over a recorded candidate set, exactly as the
/// gate does: the LIST route supplies the candidates, the DETAIL route
/// supplies the delivery evidence.
fn capacity_gate_resolve(
    implementer: &str,
    list_rows: &[Task],
    detail_rows: &[Task],
) -> (Vec<Task>, Vec<String>) {
    lobster_state::resolve_delivery_state(
        |task_id| {
            detail_rows
                .iter()
                .find(|row| row.id == task_id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("no recorded detail row for {task_id}"))
        },
        list_rows,
        implementer,
        "current-task",
    )
}

#[test]
fn capacity_gate_recording_is_a_frozen_shape_preserving_payload() {
    let fixture = capacity_gate_fixture();
    let list_rows = fixture["listRows"]
        .as_array()
        .expect("the recording carries list rows");
    let detail_rows = fixture["detailRows"]
        .as_array()
        .expect("the recording carries detail rows");
    assert!(!list_rows.is_empty(), "the recording is empty");
    assert_eq!(
        list_rows.len(),
        detail_rows.len(),
        "every recorded candidate has a recorded detail read"
    );

    // The LIST route does not project comment bodies — that is exactly why
    // the gate needs one detail read per candidate. The recording keeps
    // that shape, so the fixture cannot pass if the projection changes.
    for row in list_rows {
        assert!(
            row.get("comments").is_none(),
            "the list route projects no comment bodies: {row}"
        );
    }
    for row in detail_rows {
        assert!(
            row.get("comments").map(|c| c.is_array()).unwrap_or(false),
            "the detail route carries the comment bodies: {row}"
        );
    }

    // The live key sets, verbatim.
    let expected_list: Vec<String> = CAPACITY_GATE_LIST_KEYS
        .iter()
        .map(|key| key.to_string())
        .collect();
    let expected_detail: Vec<String> = CAPACITY_GATE_DETAIL_KEYS
        .iter()
        .map(|key| key.to_string())
        .collect();
    for row in list_rows {
        let mut keys: Vec<String> = row.as_object().expect("a row is an object").keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, expected_list, "the recorded list row changed shape");
    }
    for row in detail_rows {
        let mut keys: Vec<String> = row.as_object().expect("a row is an object").keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, expected_detail, "the recorded detail row changed shape");
    }

    // Ids stay uuid-shaped: the detail read is keyed by id.
    for row in list_rows.iter().chain(detail_rows.iter()) {
        let id = row["id"].as_str().expect("a row carries an id");
        assert!(looks_like_uuid(id), "the recorded id is not uuid-shaped: {id}");
    }

    // No live identifier, name or task text entered the recording.
    let blob = serde_json::to_string(&fixture).expect("the fixture serialises");
    for name in ["Rowan", "Quinn", "Ash", "Lox", "Tom"] {
        assert!(
            !blob.contains(name),
            "a live name entered the recording: {name}"
        );
    }
    assert!(
        !blob.contains("sindustries.co.nz"),
        "a live host entered the recording"
    );
}

#[test]
fn capacity_gate_counted_set_over_the_recorded_payload_matches_the_live_claim() {
    let fixture = capacity_gate_fixture();
    let list_rows = capacity_gate_rows(&fixture, "listRows");
    let detail_rows = capacity_gate_rows(&fixture, "detailRows");
    let delivered = capacity_gate_claim(&fixture, "delivered");
    let undelivered = capacity_gate_claim(&fixture, "undelivered");
    let implementers = capacity_gate_claim(&fixture, "implementers");
    assert!(!implementers.is_empty(), "the recording names no implementer");

    for implementer in &implementers {
        let (counted, warnings) = capacity_gate_resolve(implementer, &list_rows, &detail_rows);
        assert!(
            warnings.is_empty(),
            "every recorded candidate has a recorded detail read: {warnings:?}"
        );

        // The INDEPENDENT derivation: over the same candidate set and the
        // same rule, using the claim the live recording made.
        let expected = list_rows
            .iter()
            .filter(|row| row.assignee.as_deref() == Some(implementer.as_str()))
            .filter(|row| undelivered.contains(&row.id))
            .count();
        let count = lobster_state::implementer_doing_capacity_count(
            &counted,
            "current-task",
            implementer,
        );
        assert_eq!(
            count, expected,
            "the counted set must equal the independently derived count for {implementer}"
        );

        // A delivered candidate is recognised as delivered on the detail
        // read, so it never consumes a slot — whoever its attention row
        // names.
        for row in &counted {
            if delivered.contains(&row.id) {
                assert!(
                    lobster_state::is_delivered(row),
                    "a recorded delivered candidate must read as delivered: {}",
                    row.id
                );
            }
        }
        // An UNDELIVERED candidate consumes a slot — including one whose
        // attention row names somebody else, or names nobody at all.
        for row in &counted {
            if undelivered.contains(&row.id) {
                assert!(
                    !lobster_state::is_delivered(row),
                    "a recorded undelivered candidate must not read as delivered: {}",
                    row.id
                );
            }
        }
    }
}

#[test]
fn capacity_gate_count_is_independent_of_an_attention_reconciliation() {
    let fixture = capacity_gate_fixture();
    let list_rows = capacity_gate_rows(&fixture, "listRows");
    let detail_rows = capacity_gate_rows(&fixture, "detailRows");
    let undelivered = capacity_gate_claim(&fixture, "undelivered");
    let implementers = capacity_gate_claim(&fixture, "implementers");

    let counts = |rows: &[Task]| -> Vec<usize> {
        implementers
            .iter()
            .map(|implementer| {
                let (counted, warnings) = capacity_gate_resolve(implementer, rows, &detail_rows);
                assert!(warnings.is_empty(), "every recorded candidate has a detail read");
                lobster_state::implementer_doing_capacity_count(&counted, "current-task", implementer)
            })
            .collect()
    };

    let before = counts(&list_rows);

    // Reconcile the attention-owner stack on the SAME recorded payload:
    // every row's stack is rewritten. Status and delivery state are
    // untouched (AC3).
    let mut reconciled = list_rows.clone();
    for row in &mut reconciled {
        row.attention_owners = vec!["Person Z".to_string()];
    }
    let after = counts(&reconciled);

    assert_eq!(
        before, after,
        "reconciling the attention stack must not move the capacity count (AC3)"
    );

    // After the reconciliation the undelivered candidates' attention head
    // names somebody ELSE, and they are still counted (AC1).
    let (counted, _) = capacity_gate_resolve(
        implementers
            .iter()
            .find(|implementer| {
                list_rows.iter().any(|row| {
                    row.assignee.as_deref() == Some(implementer.as_str())
                        && undelivered.contains(&row.id)
                })
            })
            .expect("the recording has an implementer with an undelivered candidate"),
        &reconciled,
        &detail_rows,
    );
    let still_counted = counted
        .iter()
        .filter(|row| undelivered.contains(&row.id))
        .count();
    assert!(
        still_counted > 0,
        "an undelivered candidate whose attention head names somebody else still consumes a slot"
    );
}

#[test]
fn capacity_gate_marker_without_a_pr_url_is_not_delivery() {
    // AC2's third case: a `doing` task whose delivery PR is recorded but
    // whose `[implementer-prs]` comment carries NO PR URL is NOT counted as
    // delivered — so it consumes a slot again.
    let fixture = capacity_gate_fixture();
    let list_rows = capacity_gate_rows(&fixture, "listRows");
    let mut detail_rows = capacity_gate_rows(&fixture, "detailRows");
    let delivered = capacity_gate_claim(&fixture, "delivered");
    let implementers = capacity_gate_claim(&fixture, "implementers");

    let implementer = implementers
        .iter()
        .find(|implementer| {
            let candidates: Vec<&Task> = list_rows
                .iter()
                .filter(|row| row.assignee.as_deref() == Some(implementer.as_str()))
                .collect();
            !candidates.is_empty()
                && candidates.iter().all(|row| delivered.contains(&row.id))
        })
        .expect("the recording has an implementer whose candidates are all delivered");

    let (counted, _) = capacity_gate_resolve(implementer, &list_rows, &detail_rows);
    assert_eq!(
        lobster_state::implementer_doing_capacity_count(&counted, "current-task", implementer),
        0,
        "a delivered candidate consumes no slot"
    );

    // Strip the PR URL from every recorded delivery-marker comment. The
    // marker line survives; the URL does not.
    let mut stripped = 0usize;
    for row in &mut detail_rows {
        for comment in &mut row.comments {
            let Some(text) = comment.text.as_mut() else {
                continue;
            };
            if !text.lines().any(|line| {
                let trimmed = line.trim();
                trimmed.starts_with("[implementer-prs]") || trimmed.starts_with("[rowan-prs]")
            }) {
                continue;
            }
            *text = text
                .lines()
                .map(|line| {
                    let trimmed = line.trim();
                    if trimmed.starts_with("[implementer-prs]") || trimmed.starts_with("[rowan-prs]") {
                        format!(
                            "{} ",
                            trimmed.split_whitespace().next().unwrap_or_default()
                        )
                    } else {
                        line.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
            stripped += 1;
        }
    }
    assert!(stripped > 0, "the recording carries delivery-marker comments");

    let (counted, _) = capacity_gate_resolve(implementer, &list_rows, &detail_rows);
    assert_eq!(
        lobster_state::implementer_doing_capacity_count(&counted, "current-task", implementer),
        2,
        "a marker without a PR URL is not delivery, so the candidate consumes a slot again"
    );
}

#[test]
fn capacity_gate_reported_number_matches_an_independent_derivation() {
    // AC1's last clause: the count the gate REPORTS equals a count derived
    // independently, over the same candidate set and the same rule.
    let fixture = capacity_gate_fixture();
    let list_rows = capacity_gate_rows(&fixture, "listRows");
    let mut detail_rows = capacity_gate_rows(&fixture, "detailRows");
    let delivered = capacity_gate_claim(&fixture, "delivered");
    let undelivered = capacity_gate_claim(&fixture, "undelivered");
    let implementers = capacity_gate_claim(&fixture, "implementers");

    let implementer = implementers
        .iter()
        .find(|implementer| {
            let candidates: Vec<&Task> = list_rows
                .iter()
                .filter(|row| row.assignee.as_deref() == Some(implementer.as_str()))
                .collect();
            !candidates.is_empty()
                && candidates.iter().all(|row| delivered.contains(&row.id))
        })
        .expect("the recording has an implementer whose candidates are all delivered");

    // Strip the URLs so the gate reaches its limit and its failure string
    // names a number that can be read.
    for row in &mut detail_rows {
        for comment in &mut row.comments {
            let Some(text) = comment.text.as_mut() else {
                continue;
            };
            if text.lines().any(|line| {
                let trimmed = line.trim();
                trimmed.starts_with("[implementer-prs]") || trimmed.starts_with("[rowan-prs]")
            }) {
                *text = text
                    .lines()
                    .map(|line| {
                        let trimmed = line.trim();
                        if trimmed.starts_with("[implementer-prs]") || trimmed.starts_with("[rowan-prs]") {
                            format!(
                                "{} ",
                                trimmed.split_whitespace().next().unwrap_or_default()
                            )
                        } else {
                            line.to_string()
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
            }
        }
    }

    let (counted, _) = capacity_gate_resolve(implementer, &list_rows, &detail_rows);

    // The independent derivation, from the recorded claim.
    let expected = list_rows
        .iter()
        .filter(|row| row.assignee.as_deref() == Some(implementer.as_str()))
        .filter(|row| {
            delivered.contains(&row.id)
                // the URL was stripped, so a recorded delivered candidate now
                // reads as undelivered
                || undelivered.contains(&row.id)
        })
        .count();

    let failures = lobster_state::implementer_doing_capacity_failures(
        &counted,
        "current-task",
        implementer,
    );
    assert_eq!(
        failures,
        vec![format!(
            "Implementer `{implementer}` already has {expected} active task(s) in `doing` (limit 2)."
        )],
        "the reported number must equal the independent derivation, and the failure string stays byte-identical"
    );
}

// ---- delivered-task contract (task e3a3f373, AC2 + AC5) ----
//
// The deadlock this task fixes: a code task in `ready` whose implementation
// has already landed (a delivery marker naming a merged PR) was blocked by
// the implementer-doing-capacity gate. `code_task_verify_delivery` is gated
// on the previous stage's `criteriaMet`, so a false there stranded the task
// behind a gate that guards a transition it no longer needs.
//
// The contract has two halves and both are checked here:
//   1. `code_task_ready_checks` must not block a delivered task, and must
//      emit `criteriaMet: true` under the exact JSON key the lobster's
//      `run_if_criteria_met.py` adapter reads.
//   2. That adapter must therefore run the next stage
//      (`code_task_verify_delivery`).
//
// The candidate set is the PRODUCTION RECORDING in
// `fixtures/capacity_gate/doing-candidate-set.json`, so the test exercises
// the same rule the gate uses on real rows.

/// The deadlock's task shape: a code task sitting in `ready` whose
/// implementation already landed — the delivery marker names a merged PR.
fn delivered_task_in_ready(assignee: &str) -> Task {
    Task {
        id: "0d017d05-31ba-4409-b7a7-d1b09633ec9d".to_string(),
        title: "Capacity gate over-counts an implementer's doing tasks".to_string(),
        status: "ready".to_string(),
        assignee: Some(assignee.to_string()),
        task_type: Some("code".to_string()),
        comments: vec![TaskComment {
            author: Some("Rowan".to_string()),
            text: Some(
                "[implementer-prs] https://github.com/Stoffer-Industries/sindustries/pull/1303"
                    .to_string(),
            ),
            created_at: Some("2026-12-23T01:04:29Z".to_string()),
            ..TaskComment::default()
        }],
        ..Task::default()
    }
}

/// `StageArgs` that point at an unreachable base URL on purpose: the
/// delivered path must not make a single API call, and a test that proves it
/// must not be able to pass by accident on a live server.
fn hermetic_stage_args() -> StageArgs {
    StageArgs {
        base_url: "http://127.0.0.1:1".to_string(),
        dry_run: true,
        repo: Path::new(".").to_path_buf(),
        workspace_root: None,
    }
}

/// The recorded candidate set with every delivery-marker PR URL stripped, so
/// both recorded `doing` candidates read as UNDELIVERED and the implementer
/// sits exactly at the capacity limit. That is the state in which the gate
/// genuinely refuses — without it, "not blocked" would prove nothing.
fn recorded_candidate_set_at_the_limit() -> (String, Vec<Task>, Vec<Task>) {
    let fixture = capacity_gate_fixture();
    let list_rows = capacity_gate_rows(&fixture, "listRows");
    let mut detail_rows = capacity_gate_rows(&fixture, "detailRows");
    let implementers = capacity_gate_claim(&fixture, "implementers");

    let implementer = implementers
        .iter()
        .find(|implementer| {
            let candidates: Vec<&Task> = list_rows
                .iter()
                .filter(|row| row.assignee.as_deref() == Some(implementer.as_str()))
                .collect();
            !candidates.is_empty()
                && candidates.iter().all(|row| row.status == "doing")
        })
        .expect("the recording has an implementer with doing candidates")
        .clone();

    for row in &mut detail_rows {
        for comment in &mut row.comments {
            let Some(text) = comment.text.as_mut() else {
                continue;
            };
            if !text.lines().any(|line| {
                let trimmed = line.trim();
                trimmed.starts_with("[implementer-prs]") || trimmed.starts_with("[rowan-prs]")
            }) {
                continue;
            }
            *text = text
                .lines()
                .map(|line| {
                    let trimmed = line.trim();
                    if trimmed.starts_with("[implementer-prs]") || trimmed.starts_with("[rowan-prs]") {
                        format!("{} ", trimmed.split_whitespace().next().unwrap_or_default())
                    } else {
                        line.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n");
        }
    }

    (implementer, list_rows, detail_rows)
}

#[test]
fn delivered_task_contract_test() {
    // AC5: a task in `ready` with a delivery marker for a merged PR is not
    // blocked by the capacity gate.
    let (implementer, list_rows, detail_rows) = recorded_candidate_set_at_the_limit();
    let (counted, _) = capacity_gate_resolve(&implementer, &list_rows, &detail_rows);
    let failures = lobster_state::implementer_doing_capacity_failures(
        &counted,
        "current-task",
        &implementer,
    );
    assert!(
        !failures.is_empty(),
        "the recorded candidate set must put the implementer at the capacity limit, \
         otherwise 'not blocked' would prove nothing: {failures:?}"
    );

    // The delivered task is the one the gate must not refuse.
    let task = delivered_task_in_ready(&implementer);
    assert!(
        !crate::spec_check_ready::capacity_gate_applies(&task),
        "a task whose implementation already landed is not starting new work, so the \
         start-work gate does not apply to it"
    );

    // Drive the real stage body. It must not make an API call, so the
    // unreachable base URL is safe. The recorded candidate set is handed to
    // the stage through the seam, so the capacity gate is genuinely
    // EVALUATED here: with the pre-fix gate this task would be refused,
    // because the implementer is at the capacity limit in the recorded
    // candidate set.
    let envelope = Envelope {
        task,
        ..Envelope::default()
    };
    let env = crate::spec_check_ready::code_task_ready_checks_with_envelope(
        hermetic_stage_args(),
        envelope,
        crate::spec_check_ready::CapacityGateCandidates::Recorded {
            tasks: list_rows,
            detail: detail_rows,
        },
    )
    .expect("the ready-checks stage must not fail on a delivered task");

    assert!(
        env.failures.is_empty(),
        "a delivered task must not be blocked by the capacity gate: {:?}",
        env.failures
    );
    assert!(
        env.criteria_met,
        "the stage must report the gate as met so the pipeline can continue"
    );

    // The gate the lobster reads is the camelCase JSON key.
    let json = serde_json::to_value(&env).expect("the envelope must serialise");
    assert_eq!(
        json.get("criteriaMet"),
        Some(&Value::Bool(true)),
        "the envelope must carry `criteriaMet: true` under the key the stage-gating adapter reads: {json}"
    );
}

#[test]
fn capacity_gate_seam_refuses_an_undelivered_task_at_the_limit() {
    // The control for the two tests above. The SAME recorded candidate set,
    // driven through the SAME seam, must refuse a task that has NOT
    // delivered. If this test ever passes, the seam is a no-op and the
    // delivered-task tests are vacuous again — the exact failure mode the
    // seam exists to remove.
    let (implementer, list_rows, detail_rows) = recorded_candidate_set_at_the_limit();

    let mut task = delivered_task_in_ready(&implementer);
    // Strip the delivery marker: this task has NOT delivered, so the
    // start-work gate applies to it.
    task.comments.clear();

    let envelope = Envelope {
        task,
        ..Envelope::default()
    };
    let env = crate::spec_check_ready::code_task_ready_checks_with_envelope(
        hermetic_stage_args(),
        envelope,
        crate::spec_check_ready::CapacityGateCandidates::Recorded {
            tasks: list_rows,
            detail: detail_rows,
        },
    )
    .expect("the ready-checks stage must not fail on an undelivered task");

    assert!(
        !env.failures.is_empty(),
        "the recorded candidate set puts the implementer at the capacity limit, so an \
         undelivered task must be refused by the gate"
    );
    assert!(
        env.failures
            .iter()
            .any(|failure| failure.contains("active task(s) in `doing`")),
        "the refusal must name the capacity limit, not something else: {:?}",
        env.failures
    );
    assert!(
        !env.criteria_met,
        "a refused task must not report its criteria as met: {:?}",
        env.failures
    );
}

#[test]
fn delivered_task_reaches_verify_delivery_stage() {
    // AC2: the stage gating must not strand a delivered task behind a
    // start-work gate — the pipeline can reach `code-task-verify-delivery`.
    let (implementer, list_rows, detail_rows) = recorded_candidate_set_at_the_limit();
    let envelope = Envelope {
        task: delivered_task_in_ready(&implementer),
        ..Envelope::default()
    };
    let env = crate::spec_check_ready::code_task_ready_checks_with_envelope(
        hermetic_stage_args(),
        envelope,
        crate::spec_check_ready::CapacityGateCandidates::Recorded {
            tasks: list_rows,
            detail: detail_rows,
        },
    )
    .expect("the ready-checks stage must not fail on a delivered task");
    let envelope_json = serde_json::to_string(&env).expect("the envelope must serialise");

    // The adapter the lobster runs between `code_task_ready_checks` and
    // `code_task_verify_delivery`. It runs the next stage only when the
    // previous envelope says `criteriaMet`.
    let output = run_stage_gate(&envelope_json);
    assert!(
        output.contains("VERIFY_DELIVERY_STAGE_RAN"),
        "the verify-delivery stage must run for a delivered task: {output}"
    );

    // The guard is real, not vacuous: a stage that did NOT meet its criteria
    // must not run the next one.
    let blocked = json!({"criteriaMet": false, "failures": ["still blocked"]}).to_string();
    let output = run_stage_gate(&blocked);
    assert!(
        !output.contains("VERIFY_DELIVERY_STAGE_RAN"),
        "a stage that did not meet its criteria must not run the next stage: {output}"
    );

    // The lobster really does gate `code_task_verify_delivery` on that adapter.
    let yaml = fs::read_to_string("code-task.lobster.yaml")
        .or_else(|_| fs::read_to_string("agents/workflows/feature-task/code-task.lobster.yaml"))
        .expect("the code-task lobster definition must be readable");
    let step = yaml
        .split("- id: ")
        .find(|block| block.starts_with("code_task_verify_delivery"))
        .expect("the code-task pipeline declares a `code_task_verify_delivery` step");
    assert!(
        step.contains("run_if_criteria_met.py"),
        "the verify-delivery step must be gated on the previous stage's criteriaMet: {step}"
    );
}

/// Path to the stage-gating adapter, resolved from either the crate directory
/// (where `cargo test` runs) or the repository root.
fn stage_gate_adapter() -> std::path::PathBuf {
    for candidate in [
        Path::new("../run_if_criteria_met.py"),
        Path::new("agents/workflows/run_if_criteria_met.py"),
    ] {
        if candidate.exists() {
            return candidate.to_path_buf();
        }
    }
    panic!("the stage-gating adapter must sit next to the crate or at agents/workflows/run_if_criteria_met.py");
}

/// Pipe an envelope through the real stage-gating adapter and report whether
/// the next stage ran.
fn run_stage_gate(envelope: &str) -> String {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new("python3")
        .arg(stage_gate_adapter())
        .arg("--")
        .arg("sh")
        .arg("-c")
        .arg("echo VERIFY_DELIVERY_STAGE_RAN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("python3 must be available to drive the stage-gating adapter");
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        stdin
            .write_all(envelope.as_bytes())
            .expect("the envelope must reach the adapter");
    }
    let output = child.wait_with_output().expect("the adapter must finish");
    assert!(
        output.status.success(),
        "the stage-gating adapter must exit zero: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}
