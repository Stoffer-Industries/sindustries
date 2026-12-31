//! `ac-audit` — read-only sweep for tasks whose acceptance criteria the
//! AC-coverage gate cannot see.
//!
//! A task description written in the prose AC form (`- AC1. ...`) parsed to
//! ZERO criteria under the old parser, so the gate had nothing to check and
//! returned `failures: []` — a *vacuous* pass, not a clean one (task
//! `6bf6e9a4`). This sweep measures how many currently-open tasks are in that
//! shape, so the blast radius of the stricter gate is a number instead of a
//! worry.
//!
//! Two properties are load-bearing:
//!
//! 1. **Read-only.** It reads a task snapshot from disk and writes a report to
//!    stdout. It never calls the Tasks API, never mutates a task, and never
//!    re-litigates an approval. The sweep may only SURFACE affected tasks.
//! 2. **Same grammar as the gate.** The old count and the new count both come
//!    from `ac_parsing.rs` — the module the gate itself reads. A third
//!    re-implementation of the AC grammar would be exactly the defect family
//!    this task exists for (two parsers quietly disagreeing).

use crate::ac_parsing::{parse_ac_entries_canonical_only, task_description_acs};
use serde::{Deserialize, Serialize};

/// One task in the snapshot the sweep reads.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AcAuditTask {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) title: Option<String>,
    #[serde(default)]
    pub(crate) status: Option<String>,
    #[serde(default)]
    pub(crate) description: Option<String>,
}

/// The snapshot file shape: `{"tasks": [...]}`. A bare JSON array of tasks is
/// accepted too — a sweep input is easy to build by hand and the extra
/// ceremony buys nothing here.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AcAuditInput {
    #[serde(default)]
    pub(crate) tasks: Vec<AcAuditTask>,
}

/// One task's row in the report.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AcAuditTaskReport {
    pub(crate) id: String,
    pub(crate) title: Option<String>,
    pub(crate) status: Option<String>,
    /// Criteria the OLD (canonical-checkbox-only) parser found.
    pub(crate) old_ac_count: usize,
    /// Criteria the FIXED parser finds.
    pub(crate) new_ac_count: usize,
    /// The labels the fixed parser found, in order.
    pub(crate) labels: Vec<String>,
    /// True when the old parser found nothing and the fixed parser found
    /// something: the shape that let the gate pass vacuously.
    pub(crate) vacuous: bool,
}

/// The sweep report.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AcAuditReport {
    /// Tasks read from the snapshot.
    pub(crate) scanned_task_count: usize,
    /// Tasks whose description the old parser read as zero criteria.
    pub(crate) tasks_with_zero_old_acs: usize,
    /// Tasks that were vacuously passing: zero under the old parser, more
    /// than zero under the fixed one.
    pub(crate) vacuous_task_count: usize,
    /// Every scanned task, most-affected first.
    pub(crate) tasks: Vec<AcAuditTaskReport>,
}

/// Audit one task description against both parsers.
fn audit_task(task: &AcAuditTask) -> AcAuditTaskReport {
    let description = task.description.as_deref().unwrap_or("");
    let old_ac_count = parse_ac_entries_canonical_only(description).len();
    let new_entries = task_description_acs(description);
    let new_ac_count = new_entries.len();
    AcAuditTaskReport {
        id: task.id.clone(),
        title: task.title.clone(),
        status: task.status.clone(),
        old_ac_count,
        new_ac_count,
        labels: new_entries.into_iter().map(|(label, _)| label).collect(),
        vacuous: old_ac_count == 0 && new_ac_count > 0,
    }
}

/// Audit every task in the snapshot.
fn audit_tasks(tasks: &[AcAuditTask]) -> AcAuditReport {
    let mut rows: Vec<AcAuditTaskReport> = tasks.iter().map(audit_task).collect();
    // Most-affected first, then a stable id order, so two runs over the same
    // snapshot produce the same report.
    rows.sort_by(|a, b| {
        b.vacuous
            .cmp(&a.vacuous)
            .then(b.new_ac_count.cmp(&a.new_ac_count))
            .then(a.id.cmp(&b.id))
    });
    AcAuditReport {
        scanned_task_count: rows.len(),
        tasks_with_zero_old_acs: rows.iter().filter(|r| r.old_ac_count == 0).count(),
        vacuous_task_count: rows.iter().filter(|r| r.vacuous).count(),
        tasks: rows,
    }
}

pub(crate) fn ac_audit(args: &crate::AcAuditArgs) -> anyhow::Result<String> {
    let raw = std::fs::read_to_string(&args.tasks).map_err(|e| {
        anyhow::anyhow!("cannot read task snapshot {}: {e}", args.tasks.display())
    })?;
    let input: AcAuditInput = match serde_json::from_str(&raw) {
        Ok(input) => input,
        Err(array_error) => {
            // Fall back to a bare array of tasks.
            let tasks: Vec<AcAuditTask> = serde_json::from_str(&raw).map_err(|_| {
                anyhow::anyhow!(
                    "cannot parse task snapshot {}: {array_error}",
                    args.tasks.display()
                )
            })?;
            AcAuditInput { tasks }
        }
    };
    let report = audit_tasks(&input.tasks);
    serde_json::to_string_pretty(&report)
        .map_err(|e| anyhow::anyhow!("cannot serialise the audit report: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CANONICAL_TASK: &str = "**Acceptance Criteria**\n\n- [ ] AC1: the first outcome\n- [ ] AC2: the second outcome\n";

    const PROSE_TASK: &str = "**Acceptance Criteria**\n\n- AC1: the first outcome\n- AC2: the second outcome\n";

    const NO_AC_TASK: &str = "**Summary**\n\nJust prose, no acceptance criteria at all.\n";

    fn task(id: &str, description: &str) -> AcAuditTask {
        AcAuditTask {
            id: id.to_string(),
            title: Some("t".to_string()),
            status: Some("doing".to_string()),
            description: Some(description.to_string()),
        }
    }

    #[test]
    fn prose_form_task_is_reported_as_vacuous() {
        let row = audit_task(&task("task-1", PROSE_TASK));
        assert_eq!(row.old_ac_count, 0);
        assert_eq!(row.new_ac_count, 2);
        assert_eq!(row.labels, vec!["AC1", "AC2"]);
        assert!(row.vacuous);
    }

    #[test]
    fn canonical_task_is_not_vacuous() {
        let row = audit_task(&task("task-2", CANONICAL_TASK));
        assert_eq!(row.old_ac_count, 2);
        assert_eq!(row.new_ac_count, 2);
        assert!(!row.vacuous);
    }

    #[test]
    fn task_without_criteria_is_not_vacuous() {
        let row = audit_task(&task("task-3", NO_AC_TASK));
        assert_eq!(row.old_ac_count, 0);
        assert_eq!(row.new_ac_count, 0);
        assert!(!row.vacuous);
    }

    #[test]
    fn report_counts_vacuous_tasks() {
        let report = audit_tasks(&[
            task("task-1", PROSE_TASK),
            task("task-2", CANONICAL_TASK),
            task("task-3", NO_AC_TASK),
            task("task-4", PROSE_TASK),
        ]);
        assert_eq!(report.scanned_task_count, 4);
        assert_eq!(report.vacuous_task_count, 2);
        // Three tasks have no canonical criteria: the two prose ones and the
        // one with no criteria at all.
        assert_eq!(report.tasks_with_zero_old_acs, 3);
        // The vacuous rows sort first.
        assert!(report.tasks[0].vacuous);
        assert!(report.tasks[1].vacuous);
    }

    #[test]
    fn report_is_stable_across_runs() {
        let tasks = vec![
            task("task-b", PROSE_TASK),
            task("task-a", PROSE_TASK),
            task("task-c", CANONICAL_TASK),
        ];
        let first = audit_tasks(&tasks);
        let second = audit_tasks(&tasks);
        assert_eq!(
            serde_json::to_string(&first).unwrap(),
            serde_json::to_string(&second).unwrap()
        );
        assert_eq!(first.tasks[0].id, "task-a");
    }

    #[test]
    fn snapshot_accepts_both_object_and_array_shapes() {
        let object = r#"{"tasks":[{"id":"task-1","description":"- AC1: x"}]}"#;
        let array = r#"[{"id":"task-1","description":"- AC1: x"}]"#;
        let from_object = audit_tasks(
            &serde_json::from_str::<AcAuditInput>(object)
                .unwrap()
                .tasks,
        );
        let from_array = audit_tasks(&serde_json::from_str::<Vec<AcAuditTask>>(array).unwrap());
        assert_eq!(from_object.vacuous_task_count, 1);
        assert_eq!(from_array.vacuous_task_count, 1);
    }
}
