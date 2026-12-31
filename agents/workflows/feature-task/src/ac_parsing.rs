//! AC parsing and validation for the feature-task workflow.
//!
//! Extracted from `main.rs` (2026-W32 audit, finding: "Feature-task workflow
//! remains a 7,120-line Rust entrypoint"). The cluster is pure text parsing
//! — no I/O, no network, no state — so it can be exercised as a focused unit
//! without spinning up the full workflow surface.
//!
//! Public surface (all `pub(crate)` — only `main.rs` consumes these):
//! - `Evidence` / `AcEvidence` — parsed AC shapes
//! - `extract_ac_section` / `parse_evidence` / `strip_trailing_evidence` / `parse_ac_line` — parsing helpers
//! - `task_description_acs` / `unchecked_task_ac_labels` / `ac_labels_in_pr_body` / `ac_labels_needing_new_pr` — task + PR AC extraction
//! - `task_ac_vs_open_pr_failures` / `verify_pr_acs_failures` — lobster gate checks

use regex::Regex;
use std::collections::HashMap;

/// A file entry in a PR's diff. Mirrors the shape of `gh pr view --json files`
/// entries that `main.rs` surfaces to the gate layer. Step-2 scaffolding for
/// task 5e35dc25 — the production wiring lands in a follow-up commit that
/// has `pr_changed_files` return `Vec<PrFile>` so the gate layer can carry
/// per-file metadata (additions/deletions) alongside the filename.
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PrFile {
    pub(crate) filename: String,
}

/// Evidence annotation recognised on a feature-task PR AC line.
///
/// Priority order: `TestId` (e2e/unit, always prefer this) → `NotTested`
/// (explicit opt-out with reason) → `NotCode` / `Pr` / `Signoff` (non-code
/// or human-judgement ACs).
///
/// `file:` was removed — it encouraged citing implementation files instead of
/// test files. Use `testID` for any automated test, or `not tested` with a
/// substantive reason when automation is genuinely impractical.
///
/// All variants accept an optional emoji prefix before the keyword so PRs are
/// visually scannable at a glance (e.g. `(🧪 testID: 4)` ≡ `(testID: 4)`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Evidence {
    /// Playwright (e2e) or unit test reference — the default. Use this first.
    /// e.g. `(🧪 testID: cal-10-day-render)`
    TestId(String),
    /// Explicit opt-out with a reason. Use only when automated testing is
    /// genuinely impractical. e.g. `(⚠️ not tested: drag requires manual browser QA)`
    NotTested { reason: String },
    /// AC fulfilled outside the codebase (doc, spec, config).
    /// e.g. `(📄 not code: updated docs/systems/content-scheduler.md)`
    NotCode { reason: String },
    /// Covered by another merged PR. e.g. `(🔗 pr: #216)`
    Pr { reference: String },
    /// Verified by an explicit human sign-off. This is intentionally not
    /// reduced to a test or file citation: some ACs are approvals or other
    /// judgement calls that a deterministic runner cannot establish.
    /// e.g. `(✅ sign-off: Tom)`
    Signoff { approver: String },
}

/// One parsed AC line from a PR body.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(
    dead_code,
    reason = "retained as a focused parser shape for regression tests"
)]
pub(crate) struct AcEvidence {
    pub(crate) ac_label: String,
    pub(crate) description: String,
    pub(crate) evidence: Option<Evidence>,
}

/// Normalize the presentation-only differences that are common when an
/// acceptance criterion is copied into a PR body. Markdown code spans and
/// line wrapping do not change the criterion's meaning, so they must not turn
/// an otherwise valid delivery into a text-altered blocker. A final sentence
/// period is likewise presentation-only. Deliberate word changes still fail
/// because the normalized strings are compared in full.
fn normalized_ac_text(text: &str) -> String {
    text.replace('`', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches('.')
        .to_lowercase()
}

/// CI job/check citations are valid evidence, but they are not local test
/// names that the lobster can safely execute with npm/vitest. Ash verifies
/// these against the recorded CI run before granting `qa_agent` approval.
fn is_external_ci_evidence(raw: &str, test_id: &str) -> bool {
    let value = raw.to_ascii_lowercase();
    value.contains("ci job")
        || value.contains("ci run")
        || value.contains("github actions")
        || value.contains("check run")
        || (value.contains("job") && raw.contains(" — "))
        || (value.contains("runs in") && raw.contains(" — "))
        || is_external_ci_citation_name(test_id)
}

fn is_external_ci_citation_name(test_id: &str) -> bool {
    let value = test_id.to_ascii_lowercase();
    value.contains("ci job") || value.contains("ci run") || value.contains("github actions")
}

// ---- Multi-claim AC coverage (incident: PR #1161 AC3, 2026-12-08) -----
//
// AC3 on task 7e70591b reads: "CI and the relevant local/API/deployment
// contract checks are green, AND the PR body contains concise evidence
// without exposing credentials." That sentence makes TWO independent
// claims. The implementer cited ONE evidence tag — a CI job name — and the
// mechanical gate (before this fix) treated the checked `- [x]` line as
// "this AC is covered" the moment *any* recognised evidence annotation was
// present, regardless of what the annotation actually proved.
//
// A CI job citation proves the first half. It proves nothing about the
// second: `run-secret-scan.sh`'s scope is the change and the tracked tree —
// source files at a commit — and has never read a PR's description text.
// So the second clause was discharged by evidence that cannot speak to it,
// and the checked checkbox became the claimant's own unverified assertion
// about their own PR body.
//
// The fix: detect an AC that makes a claim about the PR BODY/DESCRIPTION
// text itself (as distinct from the code or CI artifacts the PR carries),
// and refuse a bare CI-job `testID` citation for it. The only `testID`
// that satisfies this half is one that names the dedicated PR-body secret
// scan check (`secret-scan-pr-body`, added alongside this fix — see
// `infra/cloud/scripts/run-secret-scan.sh --file` and the CI job of the
// same name in `.github/workflows/ci.yml`), because that is the only
// check in the repository that ever reads PR body text. `not tested`,
// `not code`, `pr:` and `sign-off` evidence are unaffected: those are
// already explicit human judgement calls or cross-references, not a claim
// that an automated check covers something it cannot see.

/// True when an AC's text asserts something about the PR BODY or
/// DESCRIPTION text itself — e.g. "the PR body contains concise evidence
/// without exposing credentials" — rather than about the code or CI
/// artifacts the PR carries. Detected by phrase rather than by AC number or
/// task id, so the rule travels with whatever the task's own AC wording
/// says instead of being pinned to one incident's label.
pub(crate) fn ac_claims_pr_body_content(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("pr body") || lower.contains("pr description")
}

/// True when a `testID` citation names the dedicated PR-body secret-scan
/// check rather than a generic CI job. A generic "CI job" citation proves
/// the change/tree gitleaks scope passed (source files at a commit); it
/// says nothing about the PR description text, which that scope has never
/// read. Matched loosely (hyphen or space, case-insensitive) so either the
/// job's display name ("secret scan (PR body)") or its machine id
/// (`secret-scan-pr-body`) is recognised.
fn is_pr_body_scan_citation(test_id: &str) -> bool {
    let value = test_id.to_ascii_lowercase();
    value.contains("secret-scan-pr-body")
        || value.contains("secret scan pr body")
        || value.contains("secret scan (pr body)")
}

/// Parse checkbox ACs as logical list items rather than physical lines.
/// Markdown permits a long list item to wrap over several lines; the old
/// line-oriented parser silently dropped those continuations and compared a
/// truncated sentence against the task AC.
pub(crate) fn parse_ac_entries(section: &str) -> Vec<(String, String)> {
    parse_ac_entries_filtered(section, false)
}

/// The canonical acceptance-criteria line form: `- [ ] ACn: text`.
const CANONICAL_AC_LINE_RE: &str =
    r"^\s*-\s*\[([xX ])\]\s+(?:\*\*)?(AC\d+)(?:\*\*)?:\s*(.*)$";

/// The prose acceptance-criteria line forms: `- ACn. text`, `- ACn: text`
/// (no checkbox at all) and the checkbox-with-dash form `- [x] ACn - text`.
///
/// A task description or PR body written in one of these shapes used to
/// parse as ZERO ACs. That is worse than a wrong parse: the coverage gate
/// then had nothing to check and returned `failures: []`, so a delivery
/// passed *vacuously* instead of failing loudly (task `6bf6e9a4`).
const PROSE_AC_LINE_RE: &str = r"^\s*-\s*(?:\[([xX ])\]\s*)?(?:\*\*)?(AC\d+)(?:\*\*)?(?:\s+[-–—]\s+|\s*[.:]\s*)(.+)$";

/// One recognised acceptance-criteria line.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AcLine {
    /// The `ACn` label.
    label: String,
    /// The AC text, with the label and separator removed.
    text: String,
    /// `Some(true)` for `- [x]`, `Some(false)` for `- [ ]`, and `None` when
    /// the line carries no checkbox at all (the prose forms). A line with no
    /// checkbox has no recorded tick, so it must never be read as a
    /// delivery claim.
    ticked: Option<bool>,
}

/// Recognise one acceptance-criteria line in any of the accepted forms.
///
/// The canonical form is matched first and keeps its exact previous
/// behaviour; the prose form is the fallback.
fn parse_ac_line_parts(canonical: &Regex, prose: &Regex, line: &str) -> Option<AcLine> {
    if let Some(cap) = canonical.captures(line) {
        return Some(AcLine {
            label: cap[2].to_string(),
            text: cap[3].to_string(),
            ticked: Some(cap[1].eq_ignore_ascii_case("x")),
        });
    }
    let cap = prose.captures(line)?;
    Some(AcLine {
        label: cap[2].to_string(),
        text: cap[3].to_string(),
        ticked: cap.get(1).map(|m| m.as_str().eq_ignore_ascii_case("x")),
    })
}

/// Recognise an acceptance-criteria line using ONLY the canonical checkbox
/// form — the grammar this parser had before the prose recogniser existed.
fn parse_ac_line_parts_canonical(canonical: &Regex, line: &str) -> Option<AcLine> {
    let cap = canonical.captures(line)?;
    Some(AcLine {
        label: cap[2].to_string(),
        text: cap[3].to_string(),
        ticked: Some(cap[1].eq_ignore_ascii_case("x")),
    })
}

pub(crate) fn parse_ac_entries_filtered(
    section: &str,
    checked_only: bool,
) -> Vec<(String, String)> {
    parse_ac_entries_impl(section, checked_only, true)
}

/// Parse AC entries using ONLY the canonical checkbox form.
///
/// This is the behaviour the parser had before the prose recogniser was
/// added, and it exists so the audit sweep can measure the OLD count beside
/// the NEW one. It is deliberately not a re-implementation: the old grammar
/// is the canonical regex this module already owns, so the audit cannot
/// disagree with the parser it is auditing.
pub(crate) fn parse_ac_entries_canonical_only(section: &str) -> Vec<(String, String)> {
    parse_ac_entries_impl(section, false, false)
}

fn parse_ac_entries_impl(
    section: &str,
    checked_only: bool,
    allow_prose: bool,
) -> Vec<(String, String)> {
    let ac_re = Regex::new(CANONICAL_AC_LINE_RE).unwrap();
    let prose_re = Regex::new(PROSE_AC_LINE_RE).unwrap();
    let mut entries = Vec::new();
    let mut current: Option<(String, String)> = None;
    // Markdown ends a list item's lazy continuation at a blank line; an
    // unindented paragraph after one (e.g. a trailing `**Effort:** ...
    // **Risk:** ...` metadata line in a task description) starts a new
    // block, not a continuation of the AC sentence above it.
    let mut blank_since_ac = false;

    let flush = |current: &mut Option<(String, String)>, entries: &mut Vec<(String, String)>| {
        if let Some((label, text)) = current.take() {
            entries.push((label, text.trim().to_string()));
        }
    };

    for line in section.lines() {
        if let Some(ac) = if allow_prose {
            parse_ac_line_parts(&ac_re, &prose_re, line)
        } else {
            parse_ac_line_parts_canonical(&ac_re, line)
        } {
            flush(&mut current, &mut entries);
            blank_since_ac = false;
            // A prose-form line carries no checkbox, so it has no recorded
            // tick. Under `checked_only` it is therefore NOT a delivery
            // claim - an unmarked AC must fail loudly, not pass silently.
            if !checked_only || ac.ticked == Some(true) {
                current = Some((ac.label, ac.text));
            }
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            blank_since_ac = true;
            continue;
        }
        // A new heading or bullet ends the current logical list item. The
        // continuation lines emitted by Markdown renderers are plain text.
        if trimmed.starts_with('#')
            || trimmed.starts_with('-')
            || (trimmed.starts_with("**") && trimmed.ends_with("**"))
        {
            flush(&mut current, &mut entries);
            continue;
        }
        if blank_since_ac {
            flush(&mut current, &mut entries);
            continue;
        }
        if current
            .as_ref()
            .is_some_and(|(_, text)| parse_evidence(text).is_some())
        {
            flush(&mut current, &mut entries);
            continue;
        }
        if let Some((_, text)) = current.as_mut() {
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(trimmed);
        }
    }
    flush(&mut current, &mut entries);
    entries
}

/// Which tick states a scoped AC collector accepts.
///
/// AC1 of task `d668dcab`: "present but unticked" and "absent" are two
/// states with different remedies and different owners, so the collector has
/// to be able to ask for either set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AcTickFilter {
    /// Only `- [x]` lines: the delivery-claim set.
    TickedOnly,
    /// Only `- [ ]` lines: the present-but-open set.
    UntickedOnly,
}

impl AcTickFilter {
    fn accepts(self, ticked: Option<bool>) -> bool {
        match self {
            AcTickFilter::TickedOnly => ticked == Some(true),
            AcTickFilter::UntickedOnly => ticked == Some(false),
        }
    }
}

/// Parse ACs in the subsection belonging to one task. A combined PR can use
/// repeated AC labels under `### Task <id>` headings; sibling sections must
/// not leak into this task's comparison.
///
/// This is the delivery-claim set: the AC lines the delivery carries as
/// `- [x]`.
fn scoped_ac_entries(task_id: &str, section: &str) -> Vec<(String, String)> {
    scoped_ac_entries_filtered(task_id, section, AcTickFilter::TickedOnly)
}

/// The present-but-open set: the AC lines the delivery carries as `- [ ]`.
///
/// A prose-form AC line carries no checkbox, so it has no recorded tick and
/// belongs to neither set.
fn scoped_unticked_ac_entries(task_id: &str, section: &str) -> Vec<(String, String)> {
    scoped_ac_entries_filtered(task_id, section, AcTickFilter::UntickedOnly)
}

fn scoped_ac_entries_filtered(
    task_id: &str,
    section: &str,
    filter: AcTickFilter,
) -> Vec<(String, String)> {
    let subsection_re = Regex::new(r"^\s*#{3,}\s+Task\s+(\S+)").unwrap();
    let task_short_id = task_id.split('-').next().unwrap_or(task_id);
    let mut entries = Vec::new();
    let mut current: Option<(String, String)> = None;
    let mut matching_section = true;
    let mut saw_any_subsection = false;
    let mut blank_since_ac = false;

    let flush = |current: &mut Option<(String, String)>, entries: &mut Vec<(String, String)>| {
        if let Some((label, text)) = current.take() {
            entries.push((label, text.trim().to_string()));
        }
    };
    let ac_re = Regex::new(CANONICAL_AC_LINE_RE).unwrap();
    let prose_re = Regex::new(PROSE_AC_LINE_RE).unwrap();

    for line in section.lines() {
        if let Some(cap) = subsection_re.captures(line) {
            flush(&mut current, &mut entries);
            blank_since_ac = false;
            let captured = &cap[1];
            matching_section = captured == task_id || captured == task_short_id;
            saw_any_subsection = true;
            continue;
        }
        if let Some(ac) = parse_ac_line_parts(&ac_re, &prose_re, line) {
            flush(&mut current, &mut entries);
            blank_since_ac = false;
            if matching_section && filter.accepts(ac.ticked) {
                current = Some((ac.label, ac.text));
            }
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            blank_since_ac = true;
            continue;
        }
        if trimmed.starts_with('#')
            || trimmed.starts_with('-')
            || (trimmed.starts_with("**") && trimmed.ends_with("**"))
        {
            flush(&mut current, &mut entries);
            continue;
        }
        if saw_any_subsection && !matching_section {
            continue;
        }
        if blank_since_ac {
            flush(&mut current, &mut entries);
            continue;
        }
        if current
            .as_ref()
            .is_some_and(|(_, text)| parse_evidence(text).is_some())
        {
            flush(&mut current, &mut entries);
            continue;
        }
        if let Some((_, text)) = current.as_mut() {
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(trimmed);
        }
    }
    flush(&mut current, &mut entries);
    entries
}

/// Extract the Acceptance Criteria section from a PR body.
///
/// Recognises `## Acceptance Criteria` and `## ACs` / `## AC` headings. When
/// no header is found, the whole body is returned so PRs without a section
/// still get validated.
pub(crate) fn extract_ac_section(body: &str) -> &str {
    // Header regex captures the leading hash run so we know the section level.
    let header_re =
        Regex::new(r"(?im)^\s{0,3}(#{2,6})\s+(?:Acceptance Criteria|ACs?)\s*:?\s*$").unwrap();
    let Some(header_cap) = header_re.captures(body) else {
        return body;
    };
    let header_match = header_cap.get(0).unwrap();
    let header_level = header_cap.get(1).unwrap().as_str().len();
    let start = header_match.end();
    let tail = &body[start..];
    // Same-or-higher heading ends the section. Deeper headings (`### …`,
    // `#### …`, …) are subsections and stay inside the AC section — that's
    // how multi-task PR bodies (one `## Acceptance Criteria` containing
    // several `### Task …` subheadings) keep their ACs together.
    let closer_pattern = format!(r"(?m)^\s{{0,3}}#{{1,{header_level}}}\s+\S");
    let next_re = Regex::new(&closer_pattern)
        .unwrap_or_else(|e| panic!("closer pattern compiles for header level {header_level}: {e}"));
    match next_re.find(tail) {
        Some(next) => &tail[..next.start()],
        None => tail,
    }
}

/// Recognise an evidence annotation that anchors the end of a string.
///
/// Each pattern allows an optional emoji (or any non-ASCII / non-letter) prefix
/// inside the parentheses so `(🧪 testID: 4)` and `(testID: 4)` are both valid.
/// The prefix is matched by `[^a-zA-Z)]*` which accepts emojis, spaces, and
/// punctuation but not letters or `)`.
pub(crate) fn parse_evidence(text: &str) -> Option<Evidence> {
    // Every body matcher here allows one level of nested parens so an
    // annotation that quotes a parenthetical inside the body — e.g.
    // `(🧪 testID: content-scheduler-api real client header set
    // (no Bearer, no cookie) > imports 1 item with only
    // x-content-ingest-secret and no Bearer)` (task afe1056c AC1-AC3) or
    // `(⚠️ not tested: … task 2850c5ac dependency-blocked — … the
    // tech design's OQ1 (whether the CTO-Craft cron currently runs
    // against production at all) is still unanswered …)` (task afe1056c
    // AC6) — is recognised as a single trailing annotation. PR #662
    // fixed the equivalent breakage in `strip_trailing_evidence`
    // (clearing the "text altered" complaint), but left the capture
    // groups here as `[^)—]+?` / `[^)]+` which still stop at the first
    // inner `)`; the lobster then reports `missing evidence` for these
    // ACs even though the description text and the trailing annotation
    // are legitimate. PR #649/#662 didn't unmask this site because
    // every "merged PR + lobster evidence gate stuck" task in the
    // original 16-task batch cited tests without nested parens in their
    // bodies — only the subsequent CTO-Craft auth-boundary PR (task
    // afe1056c, PR #633) hit it.
    //
    // `(not tested: <reason>)` and `(not code: <reason>)` come first
    // so the reason may contain colons.
    let not_tested =
        Regex::new(r"\([^a-zA-Z)]*not tested:\s*((?:[^()]+|\([^()]*\))+?)\)\s*$").unwrap();
    if let Some(cap) = not_tested.captures(text) {
        return Some(Evidence::NotTested {
            reason: cap[1].trim().to_string(),
        });
    }
    let not_code =
        Regex::new(r"\([^a-zA-Z)]*not code:\s*((?:[^()]+|\([^()]*\))+?)\)\s*$").unwrap();
    if let Some(cap) = not_code.captures(text) {
        return Some(Evidence::NotCode {
            reason: cap[1].trim().to_string(),
        });
    }
    // (testID: <value>) — preferred evidence type.
    //
    // The capture stops at the optional ` — <description>` em-dash
    // separator (whitespace-em-dash-whitespace) when one is present, so
    // `(🧪 testID: reasoning loop over PR diff — \`agents/ash/test/foo.ts\` asserts ...)`
    // extracts only `reasoning loop over PR diff` as the testID rather
    // than the entire em-dash-joined string. The ` — <desc>` half is
    // human-readable audit metadata, not part of the testID. Test execution
    // is owned by CI/Ash; the lobster only uses test-file-shaped IDs for the
    // structural PR-diff check below.
    //
    // The capture also allows one level of nested parens so a
    // describe-block name with `(...)` (e.g. `real client header set
    // (no Bearer, no cookie)` in task afe1056c AC1-AC3) is consumed
    // inside the capture rather than being chopped at the inner `)`.
    let test_id = Regex::new(
        r"\([^a-zA-Z)]*testID:\s*((?:[^)—]+|\([^)—]*\))+?)(?:\s+—\s+(?:[^()]+|\([^()]*\))*)?\)\s*$",
    )
    .unwrap();
    if let Some(cap) = test_id.captures(text) {
        return Some(Evidence::TestId(cap[1].trim().to_string()));
    }
    // (pr: #<n> or url)
    let pr_ref =
        Regex::new(r"\([^a-zA-Z)]*pr:\s*((?:[^()]+|\([^()]*\))+?)\)\s*$").unwrap();
    if let Some(cap) = pr_ref.captures(text) {
        return Some(Evidence::Pr {
            reference: cap[1].trim().to_string(),
        });
    }
    // (sign-off: <approver>) / (signoff: <approver>) — explicit human
    // judgement evidence, not a claim that a test or file proves the AC.
    let signoff = Regex::new(r"\([^a-zA-Z)]*sign[- ]?off:\s*((?:[^()]+|\([^()]*\))+?)\)\s*$").unwrap();
    if let Some(cap) = signoff.captures(text) {
        return Some(Evidence::Signoff {
            approver: cap[1].trim().to_string(),
        });
    }
    None
}

/// Strip a trailing evidence annotation from a description string.
/// Returns the description with the trailing `(...)` evidence removed.
///
/// The body matcher allows one level of nested parens inside the
/// annotation so an evidence body that quotes a description containing
/// `(...)` — e.g. `(🧪 testID: … pre-existing app.test.js (24 tests)
/// untouched …)` (task 37bbc104 AC6) — is matched as a single trailing
/// annotation instead of being chopped at the first inner `)`. The
/// previous `[^)]+` stopped at the first inner `)` and left the
/// remaining annotation text attached to the description, so
/// `task_acs_vs_delivery_pr_failures` reported the AC as "text altered"
/// even though the only difference was a legitimate evidence annotation.
pub(crate) fn strip_trailing_evidence(text: &str) -> String {
    let re = Regex::new(
        r"\s+\([^a-zA-Z)]*(?:testID|not tested|not code|pr|sign[- ]?off):\s*[^()]*+(?:\([^)]*\)[^()]*)*\)\s*$",
    )
    .unwrap();
    match re.find(text) {
        Some(m) => text[..m.start()].trim_end().to_string(),
        None => text.to_string(),
    }
}

/// Parse a single AC line. Returns `None` if the line isn't a checked AC.
#[allow(
    dead_code,
    reason = "retained as a focused single-line parser for regression tests"
)]
pub(crate) fn parse_ac_line(line: &str) -> Option<AcEvidence> {
    let ac_re = Regex::new(CANONICAL_AC_LINE_RE).unwrap();
    let prose_re = Regex::new(PROSE_AC_LINE_RE).unwrap();
    let ac = parse_ac_line_parts(&ac_re, &prose_re, line.trim())?;
    // This parser only reports CHECKED ACs, so an unmarked prose line is
    // not a checked AC.
    if ac.ticked != Some(true) {
        return None;
    }
    let ac_label = ac.label;
    let rest = ac.text;
    if rest.trim().is_empty() {
        return None;
    }
    if let Some(ev) = parse_evidence(&rest) {
        let description = strip_trailing_evidence(&rest);
        Some(AcEvidence {
            ac_label,
            description,
            evidence: Some(ev),
        })
    } else {
        Some(AcEvidence {
            ac_label,
            description: rest,
            evidence: None,
        })
    }
}

/// Build failure messages for ACs that lack evidence. Empty list = all ACs
/// in the section carry a valid evidence annotation: `(testID: ...)`,
/// `(not tested: reason)`, `(not code: reason)`, `(pr: #<n>)`, or
/// `(sign-off: approver)`.
/// Emojis are optional before the keyword.
#[allow(
    dead_code,
    reason = "retained as a focused single-PR validator for regression tests"
)]
pub(crate) fn verify_pr_acs_failures(body: &str) -> Vec<String> {
    let section = extract_ac_section(body);
    let mut failures = Vec::new();
    for (label, raw) in parse_ac_entries_filtered(section, true) {
        if parse_evidence(&raw).is_none() {
            failures.push(format!(
                "AC {label} — missing evidence. Use `(🧪 testID: <id>)` for e2e/unit tests (preferred), `(⚠️ not tested: <reason>)` when automation is impractical, `(📄 not code: <reason>)` for non-code ACs, `(🔗 pr: #<n>)` if covered by another merged PR, or `(✅ sign-off: <approver>)` for a human judgement call."
            ));
        }
    }
    failures
}

/// Evidence and changed files for one PR that contributes to delivery.
/// Historical merged PRs are included so a task can be delivered over
/// several implementation PRs without forcing the final PR to repeat every
/// earlier AC.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DeliveryPrEvidence {
    pub(crate) url: String,
    pub(crate) body: String,
    pub(crate) files: Vec<String>,
}

/// Verify task AC coverage across the complete set of delivery PRs.
///
/// An AC is satisfied when at least one delivery PR contains the same AC text
/// (after presentation-only normalization) and a recognised evidence
/// annotation. This deliberately allows a later PR to carry a subset of the
/// task's ACs while preserving the strict checks for coverage, full semantic
/// text, and evidence. The caller decides which PRs are
/// valid delivery (normally the latest PRs plus historical merged PRs).
///
/// AC1 of task `d668dcab`: an AC whose text is PRESENT in a delivery PR body
/// but UNTICKED is a third state, not the "missing" state. The delivery
/// carried it, so the remaining step is the one the AC names - for a human
/// operations step, not for the implementer. The two states therefore get
/// two different messages with two different next actions:
///
///   * present but unticked -> "present but not ticked in &lt;PR&gt;" - tick it
///     with its evidence, or record that it is a human operations step.
///   * absent from the body -> "absent from the delivery PR" - include the AC
///     with evidence in one of the implementation PRs (an implementer action).
pub(crate) fn task_acs_vs_delivery_pr_failures(
    task_id: &str,
    task_acs: &[(String, String)],
    deliveries: &[DeliveryPrEvidence],
) -> Vec<String> {
    if task_acs.is_empty() {
        return vec![];
    }
    let entries = collect_delivery_ac_entries(task_id, deliveries);
    let unticked_entries = collect_unticked_delivery_ac_entries(task_id, deliveries);

    let mut failures = Vec::new();
    for (label, task_text) in task_acs {
        let Some(candidates) = entries.get(label) else {
            // No ticked entry for this label. The delivery PR may still CARRY
            // the AC as an open `- [ ]` line - that is a different state from
            // absent, with a different next action and a different owner.
            if let Some(unticked) = unticked_entries.get(label) {
                let exact = unticked.iter().find(|(text, _)| {
                    normalized_ac_text(text) == normalized_ac_text(task_text)
                });
                match exact {
                    Some((_, idx)) => {
                        let url = &deliveries[*idx].url;
                        failures.push(format!(
                            "{label} present but not ticked in {url} — tick it with its evidence, or record that it is a human operations step."
                        ));
                    }
                    None => {
                        // Present but reworded: still an implementer action -
                        // the AC text must be copied verbatim.
                        let (pr_text, idx) = &unticked[0];
                        let url = &deliveries[*idx].url;
                        failures.push(format!(
                            "{label} text altered — task: \"{task_text}\", delivery PR {url}: \"{pr_text}\". Copy the AC text verbatim."
                        ));
                    }
                }
                continue;
            }
            failures.push(format!(
                "{label} absent from the delivery PR — include the AC with evidence in one of the implementation PRs."
            ));
            continue;
        };
        let exact: Vec<_> = candidates
            .iter()
            .filter(|(text, _, _)| normalized_ac_text(text) == normalized_ac_text(task_text))
            .collect();
        if exact.is_empty() {
            let (pr_text, _, idx) = &candidates[0];
            let url = &deliveries[*idx].url;
            failures.push(format!(
                "{label} text altered — task: \"{task_text}\", delivery PR {url}: \"{pr_text}\". Copy the AC text verbatim."
            ));
        } else if !exact.iter().any(|(_, evidence, _)| evidence.is_some()) {
            let url = &deliveries[exact[0].2].url;
            failures.push(format!(
                "{label} in delivery PR {url} is missing evidence. Append a recognised evidence annotation."
            ));
        }
    }
    failures
}

/// Parse every delivery PR's AC lines into `label -> [(text, evidence,
/// delivery_index)]`, scoped per-delivery to a `### Task <id>` subsection
/// when one is present. Shared by `task_acs_vs_delivery_pr_failures` (which
/// reports coverage/text/evidence failures) and `winning_ac_evidence_sources`
/// (which selects the one delivery whose evidence should be mechanically
/// checked for each AC), so both agree on exactly the same candidate set.
fn collect_delivery_ac_entries(
    task_id: &str,
    deliveries: &[DeliveryPrEvidence],
) -> HashMap<String, Vec<(String, Option<Evidence>, usize)>> {
    let mut entries: HashMap<String, Vec<(String, Option<Evidence>, usize)>> = HashMap::new();

    for (idx, delivery) in deliveries.iter().enumerate() {
        let section = extract_ac_section(&delivery.body);
        for (label, raw) in scoped_ac_entries(task_id, section) {
            entries.entry(label).or_default().push((
                strip_trailing_evidence(&raw),
                parse_evidence(&raw),
                idx,
            ));
        }
    }
    entries
}

/// Collect the AC labels a delivery PR body carries as PRESENT BUT UNTICKED,
/// keyed by label.
///
/// AC1 of task `d668dcab`: the delivery-claim set (`collect_delivery_ac_entries`)
/// only sees `- [x]` lines, so it used to report an open `- [ ]` AC as
/// "missing from delivery PRs" - an implementer action for a step the
/// implementer does not own. This collector supplies the other state so the
/// gate can name it.
fn collect_unticked_delivery_ac_entries(
    task_id: &str,
    deliveries: &[DeliveryPrEvidence],
) -> HashMap<String, Vec<(String, usize)>> {
    let mut entries: HashMap<String, Vec<(String, usize)>> = HashMap::new();

    for (idx, delivery) in deliveries.iter().enumerate() {
        let section = extract_ac_section(&delivery.body);
        for (label, raw) in scoped_unticked_ac_entries(task_id, section) {
            entries
                .entry(label)
                .or_default()
                .push((strip_trailing_evidence(&raw), idx));
        }
    }
    entries
}

/// Select, for each task AC, the single delivery PR whose evidence is
/// authoritative: the first delivery (in `deliveries` order) whose AC text
/// exactly matches the task description AND carries evidence — the same
/// candidate `task_acs_vs_delivery_pr_failures` accepts as satisfying the AC.
///
/// Mechanical evidence checks must key off this selection rather than
/// re-validating every delivery PR that happens to mention the label: when a
/// task is delivered over several PRs, an earlier PR's now-stale citation
/// (e.g. a file later moved or renamed) must not block a task whose current,
/// exact-text AC already has valid evidence elsewhere. ACs with no winning
/// source are omitted — `task_acs_vs_delivery_pr_failures` already reports
/// those as coverage/text/evidence failures, and there is no unambiguous
/// evidence to mechanically check.
pub(crate) fn winning_ac_evidence_sources(
    task_id: &str,
    task_acs: &[(String, String)],
    deliveries: &[DeliveryPrEvidence],
) -> HashMap<String, usize> {
    let entries = collect_delivery_ac_entries(task_id, deliveries);
    let mut winners = HashMap::new();
    for (label, task_text) in task_acs {
        let Some(candidates) = entries.get(label) else {
            continue;
        };
        let winner = candidates.iter().find(|(text, evidence, _)| {
            normalized_ac_text(text) == normalized_ac_text(task_text) && evidence.is_some()
        });
        if let Some((_, _, idx)) = winner {
            winners.insert(label.clone(), *idx);
        }
    }
    winners
}

/// Extract all ACs from a task description (both checked and unchecked), returning (label, text) pairs.
pub(crate) fn task_description_acs(description: &str) -> Vec<(String, String)> {
    parse_ac_entries(description)
        .into_iter()
        .map(|(label, raw)| (label, strip_trailing_evidence(&raw)))
        .collect()
}

/// Returns the labels of ACs in the task description that are still unchecked (`- [ ] ACN:`).
pub(crate) fn unchecked_task_ac_labels(description: &str) -> Vec<String> {
    let re = Regex::new(r"(?m)^\s*-\s*\[ \]\s+(?:\*\*)?(AC\d+)(?:\*\*)?:").unwrap();
    re.captures_iter(description)
        .map(|cap| cap[1].to_string())
        .collect()
}

/// Returns the labels of AC lines referenced anywhere in `body` (checked or unchecked).
/// Used to determine which ACs a PR covers — if an AC label appears in the PR body it was
/// included in that delivery, even if Tom hasn't checked it off the task yet.
pub(crate) fn ac_labels_in_pr_body(body: &str) -> Vec<String> {
    let ac_re = Regex::new(CANONICAL_AC_LINE_RE).unwrap();
    let prose_re = Regex::new(PROSE_AC_LINE_RE).unwrap();
    let mut labels = Vec::new();
    for line in body.lines() {
        if let Some(ac) = parse_ac_line_parts(&ac_re, &prose_re, line) {
            labels.push(ac.label);
        }
    }
    labels
}

/// Returns the checked AC labels belonging to `task_id` in a PR body.
/// Combined delivery PRs may contain several task subsections; only the
/// current task's subsection counts as delivery evidence.
pub(crate) fn task_ac_labels_in_pr_body(task_id: &str, body: &str) -> Vec<String> {
    let section = extract_ac_section(body);
    scoped_ac_entries(task_id, section)
        .into_iter()
        .map(|(label, _)| label)
        .collect()
}

/// Returns unchecked task ACs that are not mentioned in any of the provided merged PR bodies.
/// These are ACs Tom added after the PRs merged — they require a new PR before QA can verify.
pub(crate) fn ac_labels_needing_new_pr(unchecked: &[String], pr_bodies: &[String]) -> Vec<String> {
    unchecked
        .iter()
        .filter(|label| {
            !pr_bodies
                .iter()
                .any(|body| ac_labels_in_pr_body(body).contains(label))
        })
        .cloned()
        .collect()
}

/// Compare task description ACs against an open PR body at the doing → acceptance gate.
///
/// Fails if any task AC is missing from the PR, has altered text, or lacks a valid evidence annotation.
///
/// When the PR body's AC section contains one or more `### Task <id>` subsections,
/// only ACs in the subsection matching `task_id` are considered for this task's check.
/// Sibling subsections (other tasks in the same combined delivery) are not consulted,
/// so AC labels (`AC1`, `AC2`, ...) from different tasks don't collide in the
/// underlying HashMap. PR bodies without any `### Task <id>` heading fall back to
/// consuming the whole AC section — preserving the pre-#183 single-task behavior.
#[allow(
    dead_code,
    reason = "retained as a focused single-PR helper for callers and regression tests"
)]
pub(crate) fn task_ac_vs_open_pr_failures(
    task_id: &str,
    task_acs: &[(String, String)],
    body: &str,
    pr_url: &str,
) -> Vec<String> {
    if task_acs.is_empty() {
        return vec![];
    }
    let section = extract_ac_section(body);
    let mut pr_ac_map: HashMap<String, (String, Option<Evidence>)> = HashMap::new();
    for (label, raw) in scoped_ac_entries(task_id, section) {
        let evidence = parse_evidence(&raw);
        let text = strip_trailing_evidence(&raw);
        pr_ac_map.insert(label, (text, evidence));
    }
    let mut failures = Vec::new();
    for (label, task_text) in task_acs {
        match pr_ac_map.get(label) {
            None => failures.push(format!(
                "{label} missing from open PR {pr_url} — include all task ACs with evidence."
            )),
            Some((pr_text, evidence)) => {
                if normalized_ac_text(task_text) != normalized_ac_text(pr_text) {
                    failures.push(format!(
                        "{label} text altered — task: \"{task_text}\", PR: \"{pr_text}\". Copy the AC text verbatim from the task description."
                    ));
                }
                if evidence.is_none() {
                    failures.push(format!(
                        "{label} — missing evidence. Append `(🧪 testID: <id>)` for e2e/unit tests (preferred), `(⚠️ not tested: <reason>)` when automation is impractical, `(📄 not code: <reason>)` for non-code ACs, `(🔗 pr: #<n>)` if covered by another merged PR, or `(✅ sign-off: <approver>)` for a human judgement call. Emojis are optional but encouraged."
                    ));
                }
            }
        }
    }
    failures
}

// ---------------------------------------------------------------------------
// Mechanical evidence checks (task 5e35dc25 PR #1).
//
// These run the deterministic file-existence checks against each per-task
// AC's parsed `Evidence`. Test execution belongs to CI and Ash's external
// check verification; the lobster must not rerun ordinary test names against
// whatever checkout happens to be present locally. Failures here surface as the
// `[feature-task-progress-checklist]` failures that the existing
// `verify_delivery` path already aggregates — Ash's `qa_agent` should not
// run until these pass. The mechanical checks are deliberately a strict
// superset of Ash's `verify.ts` behaviour so the lobster's gate is at
// least as strict as the agent's was.

/// Mechanical evidence check failures for the `doing -> acceptance` gate.
///
/// Returns one failure string per AC whose evidence is not mechanically
/// satisfied (cited file not in the PR diff), or an
/// empty Vec if every AC's evidence passes. Subsection scoping mirrors
/// `task_ac_vs_open_pr_failures`: when the PR body contains
/// `### Task <id>` subheadings, only the current task's subsection is
/// checked. Sibling subsections are skipped.
pub(crate) fn mechanical_evidence_failures(
    task_id: &str,
    task_acs: &[(String, String)],
    body: &str,
    pr_files: &[String],
) -> Vec<String> {
    if task_acs.is_empty() {
        return vec![];
    }
    let section = extract_ac_section(body);
    let mut pr_ac_evidence: HashMap<String, (String, Option<Evidence>)> = HashMap::new();
    for (label, raw) in scoped_ac_entries(task_id, section) {
        pr_ac_evidence.insert(label, (raw.clone(), parse_evidence(&raw)));
    }

    // File-path-shape detector for `TestId` values (matches Ash's
    // `verify.ts:checkTestId` at line 101 ported verbatim).
    let test_file_re = Regex::new(r"\.(test|spec)\.[mc]?[jt]sx?$").unwrap();
    let path_in_pr = |path: &str, files: &[String]| -> bool {
        files
            .iter()
            .any(|f| f == path || f.ends_with(&format!("/{path}")))
    };

    let mut failures = Vec::new();
    for (label, task_text) in task_acs {
        let (raw, evidence) = match pr_ac_evidence.get(label) {
            Some(ev) => ev,
            // AC missing from PR — handled by `task_ac_vs_open_pr_failures`.
            None => continue,
        };
        let evidence = match evidence {
            Some(e) => e,
            // AC lacks evidence — handled by `verify_pr_acs_failures`.
            None => continue,
        };
        match evidence {
            Evidence::TestId(test_id) => {
                // A PR-body claim (e.g. "the PR body contains concise
                // evidence without exposing credentials") is a second,
                // independent claim riding on the same checkbox as whatever
                // code/CI claim the rest of the sentence makes. A generic CI
                // job citation proves only the code/CI half; it has no way
                // to see the PR description text at all, so it must not
                // silently discharge this half too. Checked first, before
                // the external-CI short-circuit below, so an AC that would
                // otherwise pass as "external CI evidence" cannot slip a
                // PR-body claim through on the same citation.
                if ac_claims_pr_body_content(task_text) && !is_pr_body_scan_citation(test_id) {
                    failures.push(format!(
                        "{label} claims the PR body/description itself carries evidence or must not expose credentials, but its evidence \"{test_id}\" does not name the dedicated PR-body secret scan — a CI job scanning source files at a commit does not scan the PR description text (see run-secret-scan.sh's documented scope). Cite the `secret-scan-pr-body` check, e.g. `(testID: secret-scan-pr-body CI job)`, in addition to any code/CI evidence this AC also claims."
                    ));
                    continue;
                }
                if is_external_ci_evidence(raw, test_id) {
                    // This is intentionally an Ash-owned external check, not
                    // a local test filter. The structured QA approval is the
                    // authoritative verification for CI job/run citations.
                    continue;
                }
                // A line citation points into a test file, but its line
                // numbers are attached to the historical PR diff. Re-running
                // the citation against today's main can select a different
                // test after later edits, so validate the stable file path
                // and leave execution to CI/Ash.
                let line_cited_file = test_id.split_once("#L").map(|(path, _)| path.trim());
                if test_file_re.is_match(test_id) || line_cited_file.is_some() {
                    let path = line_cited_file.unwrap_or(test_id);
                    if !path_in_pr(path, pr_files) {
                        failures.push(format!(
                            "{label} cites test file \"{path}\" but that file is not in the merged PR diff."
                        ));
                    }
                } else {
                    // A bare test name is evidence for CI/Ash, not a command
                    // for the lobster to execute against its local checkout.
                }
            }
            Evidence::NotTested { reason } => {
                // `not tested` is an explicit human exception. Its reason is
                // explanatory prose, not a second file citation; checking
                // for slashes here made ordinary explanations look like
                // paths and created false blockers.
                let _ = (label, reason);
            }
            Evidence::NotCode { reason: _ } => {
                // Non-code ACs are verified semantically by Ash; the lobster
                // does not infer whether an AC describes a UI flow.
            }
            Evidence::Pr { reference } => {
                // PR reference: `#<n>` or URL is a sibling cross-reference
                // and passes structurally. A same-PR file citation may have
                // explanatory prose after the path, so inspect only its first
                // token before checking the diff.
                let reference_token = reference
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_matches('`')
                    .trim_end_matches([',', '.', ';']);
                if reference_token.starts_with('#')
                    || reference_token.starts_with("http://")
                    || reference_token.starts_with("https://")
                {
                    // Sibling PR cross-reference — pass.
                } else if !path_in_pr(reference_token, pr_files) {
                    failures.push(format!(
                        "{label} cites pr reference \"{reference_token}\" but that file is not in the merged PR diff."
                    ));
                }
            }
            Evidence::Signoff { approver: _ } => {
                // Human judgement is verified semantically by Ash.
            }
        }
    }
    failures
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- parse_evidence ----

    #[test]
    fn parse_evidence_recognises_test_id() {
        assert_eq!(
            parse_evidence("foo (testID: 1234)"),
            Some(Evidence::TestId("1234".to_string()))
        );
    }

    #[test]
    fn parse_evidence_rejects_file_annotation() {
        // file: was removed — it must not be recognised as valid evidence.
        assert_eq!(parse_evidence("bar (file: apps/tasks/src/X.jsx:42)"), None);
        assert_eq!(
            parse_evidence("bar (file: src/main.rs: some_test_name)"),
            None
        );
    }

    #[test]
    fn parse_evidence_recognises_emoji_prefix_test_id() {
        assert_eq!(
            parse_evidence("foo (🧪 testID: cal-10-day-render)"),
            Some(Evidence::TestId("cal-10-day-render".to_string()))
        );
    }

    #[test]
    fn parse_evidence_truncates_test_id_at_em_dash_separator() {
        // The em-dash + description after the testID is human-readable
        // audit metadata, not part of the testID. Without truncation the
        // mechanical-evidence gate passes the entire em-dash-joined
        // string to vitest as a `-t` filter, where it never matches any
        // real `it()` description and the runner's silent-pass guard
        // reports `test failed (exit 1)` for every AC with this shape.
        assert_eq!(
            parse_evidence(
                "AC text (🧪 testID: reasoning loop over PR diff — \
                 `agents/ash/test/judgment-pattern.test.ts` asserts \
                 `agents/definitions/ash/HEARTBEAT.md` step 3 describes \
                 the unified task-queue discovery + reasoning loop with \
                 no CLI invocation.)",
            ),
            Some(Evidence::TestId(
                "reasoning loop over PR diff".to_string()
            ))
        );
        // Same shape, no emoji prefix.
        assert_eq!(
            parse_evidence(
                "AC text (testID: qa-agent-deferred — HEARTBEAT step 3 \
                 sub-step 7 posts the per-AC deferral comment.)",
            ),
            Some(Evidence::TestId("qa-agent-deferred".to_string()))
        );
        // No em-dash separator: legacy single-token shape still works.
        assert_eq!(
            parse_evidence("AC text (testID: 1234)"),
            Some(Evidence::TestId("1234".to_string()))
        );
        // Multiple em-dashes inside the description: only the first
        // (whitespace-bounded) one truncates.
        assert_eq!(
            parse_evidence("AC text (testID: simple-name — a — b — c)"),
            Some(Evidence::TestId("simple-name".to_string()))
        );
    }

    /// Regression for task afe1056c (W34 T1.1, PR #633) and the
    /// CTO-Craft import-route auth-boundary AC1-AC3/AC6 evidence: the
    /// capture groups previously stopped at the first inner `)` inside
    /// the annotation body. PR #662 fixed the same bug in
    /// `strip_trailing_evidence` (clearing the "text altered" complaint)
    /// but left `parse_evidence` capture groups as `[^)—]+?` / `[^)]+`,
    /// so the lobster still reported `missing evidence` for these ACs.
    /// The new capture `((?:[^)—]+|\([^)—]*\))+?)` allows one level of
    /// nested parens so a describe-block name containing `(...)` —
    /// `real client header set (no Bearer, no cookie)` — is consumed
    /// inside the capture rather than chopping the annotation.
    #[test]
    fn parse_evidence_allows_nested_parens_in_test_id_body() {
        // AC1 / AC2 / AC3 from PR #633 — vitest path with a
        // describe-block name that contains nested parens.
        assert_eq!(
            parse_evidence(
                "AC1: ... matches the real client's header set. (🧪 testID: \
                 content-scheduler-api real client header set (no Bearer, \
                 no cookie) > imports 1 item with only x-content-ingest-secret \
                 and no Bearer)",
            ),
            Some(Evidence::TestId(
                "content-scheduler-api real client header set (no Bearer, \
                 no cookie) > imports 1 item with only x-content-ingest-secret \
                 and no Bearer"
                    .to_string()
            ))
        );
        // Same shape, no emoji prefix.
        assert_eq!(
            parse_evidence(
                "AC text (testID: real client header set (no Bearer, \
                 no cookie) > imports 1 item)",
            ),
            Some(Evidence::TestId(
                "real client header set (no Bearer, no cookie) > \
                 imports 1 item"
                    .to_string()
            ))
        );
    }

    /// Regression for task afe1056c AC6 — the `not_tested` body matcher
    /// previously captured `[^)]+` which stopped at the inner `)` in
    /// `(whether the CTO-Craft cron currently runs against production at
    /// all)`, leaving the rest of the reason attached to the description.
    /// New matcher allows one level of nested parens so the full reason
    /// is captured.
    #[test]
    fn parse_evidence_allows_nested_parens_in_not_tested_body() {
        assert_eq!(
            parse_evidence(
                "WS validation: ... succeeds end-to-end. (⚠️ not tested: \
                 no staging environment is currently live — task 2850c5ac \
                 \"Deploy cloud staging environment\" is dependency-blocked \
                 — and the tech design's OQ1 (whether the CTO-Craft cron \
                 currently runs against production at all) is still \
                 unanswered.)",
            ),
            Some(Evidence::NotTested {
                reason: "no staging environment is currently live — \
                         task 2850c5ac \"Deploy cloud staging environment\" \
                         is dependency-blocked — and the tech design's OQ1 \
                         (whether the CTO-Craft cron currently runs against \
                         production at all) is still unanswered."
                    .to_string()
            })
        );
    }

    /// Regression for task afe1056c and any other PR whose evidence
    /// annotation quotes a parenthetical — same nested-paren capture
    /// pattern applied uniformly to `pr` and `sign-off` for consistency
    /// (the existing PR #662 strip-only fix didn't apply to these
    /// evidence kinds, but the underlying capture bug was the same).
    #[test]
    fn parse_evidence_allows_nested_parens_in_pr_and_signoff_bodies() {
        assert_eq!(
            parse_evidence("AC text (🔗 pr: #216 — covers (PR-1) and (PR-2))"),
            Some(Evidence::Pr {
                reference: "#216 — covers (PR-1) and (PR-2)".to_string()
            })
        );
        assert_eq!(
            parse_evidence(
                "AC text (✅ sign-off: Tom — reviewed (acceptance evidence) \
                 and (qa_agent verdict))",
            ),
            Some(Evidence::Signoff {
                approver: "Tom — reviewed (acceptance evidence) and \
                           (qa_agent verdict)"
                    .to_string()
            })
        );
    }

    #[test]
    fn parse_evidence_recognises_emoji_prefix_not_tested() {
        assert_eq!(
            parse_evidence("foo (⚠️ not tested: drag requires manual browser QA)"),
            Some(Evidence::NotTested {
                reason: "drag requires manual browser QA".to_string()
            })
        );
    }

    #[test]
    fn parse_evidence_recognises_emoji_prefix_not_code() {
        assert_eq!(
            parse_evidence("foo (📄 not code: updated docs/systems/content-scheduler.md)"),
            Some(Evidence::NotCode {
                reason: "updated docs/systems/content-scheduler.md".to_string()
            })
        );
    }

    #[test]
    fn parse_evidence_recognises_emoji_prefix_pr() {
        assert_eq!(
            parse_evidence("foo (🔗 pr: #216)"),
            Some(Evidence::Pr {
                reference: "#216".to_string()
            })
        );
    }

    #[test]
    fn parse_evidence_recognises_manual_signoff() {
        assert_eq!(
            parse_evidence("approval semantics reviewed (✅ sign-off: Tom)"),
            Some(Evidence::Signoff {
                approver: "Tom".to_string()
            })
        );
        assert_eq!(
            parse_evidence("approval semantics reviewed (signoff: Tom)"),
            Some(Evidence::Signoff {
                approver: "Tom".to_string()
            })
        );
    }

    #[test]
    fn parse_evidence_recognises_not_tested_reason() {
        assert_eq!(
            parse_evidence("baz (not tested: requires manual click flow)"),
            Some(Evidence::NotTested {
                reason: "requires manual click flow".to_string()
            })
        );
    }

    #[test]
    fn parse_evidence_rejects_bare_not_tested() {
        assert_eq!(parse_evidence("qux (not tested)"), None);
        assert_eq!(parse_evidence("quux"), None);
    }

    #[test]
    fn parse_evidence_recognises_not_code() {
        assert_eq!(
            parse_evidence("foo (not code: updated brain/bookmarks/specs/foo.md)"),
            Some(Evidence::NotCode {
                reason: "updated brain/bookmarks/specs/foo.md".to_string()
            })
        );
    }

    #[test]
    fn strip_trailing_evidence_strips_not_code() {
        assert_eq!(
            strip_trailing_evidence("AC text (not code: updated brain/foo.md)"),
            "AC text"
        );
    }

    /// Regression for task 37bbc104 (and 15 other actionable tasks in the
    /// same `merged PR + lobster evidence gate stuck` batch): the AC6
    /// evidence annotation quoted a parenthetical inside the body —
    /// `(🧪 testID: … pre-existing app.test.js (24 tests) untouched; full
    /// suite 32/32 passes)` — and the old `[^)]+` body matcher stopped at
    /// the inner `)`, leaving ` untouched; full suite 32/32 passes)`
    /// attached to the description. That made
    /// `task_acs_vs_delivery_pr_failures` report the AC as "text altered"
    /// even when the only difference was a legitimate evidence annotation.
    #[test]
    fn strip_trailing_evidence_handles_nested_parens_in_body() {
        let description_with_evidence = "Existing gymtrack-mcp vitest suite (24 tests) remains green; CI `gymtrack-mcp tests` job passes on a fresh PR branch. (🧪 testID: services/gymtrack-mcp/test/rateLimit.test.js — 8 new vitest cases; pre-existing app.test.js (24 tests) untouched; full suite 32/32 passes)";
        assert_eq!(
            strip_trailing_evidence(description_with_evidence),
            "Existing gymtrack-mcp vitest suite (24 tests) remains green; CI `gymtrack-mcp tests` job passes on a fresh PR branch.",
        );
    }

    #[test]
    fn strip_trailing_evidence_handles_multiple_nested_parens() {
        // Two levels of nested parens in the evidence body — still only
        // one closing paren from the matcher, but the body itself quotes
        // `(...)` twice.
        let text = "Foo bar baz (note in middle) and more. (🔗 pr: #216 — covers (PR-1) and (PR-2))";
        assert_eq!(strip_trailing_evidence(text), "Foo bar baz (note in middle) and more.");
    }

    // ---- parse_ac_line ----

    #[test]
    fn parse_ac_line_extracts_label_description_evidence() {
        let ac = parse_ac_line("- [x] AC1: Build it (testID: 7)").unwrap();
        assert_eq!(ac.ac_label, "AC1");
        assert_eq!(ac.description, "Build it");
        assert_eq!(ac.evidence, Some(Evidence::TestId("7".to_string())));
    }

    #[test]
    fn parse_ac_line_ignores_unchecked_lines() {
        assert!(parse_ac_line("- [ ] AC2: Unchecked (testID: 1)").is_none());
    }

    #[test]
    fn parse_ac_line_ignores_non_ac_bullets() {
        assert!(parse_ac_line("- [x] `npm test`").is_none());
        assert!(parse_ac_line("- [x] Some other bullet").is_none());
    }

    #[test]
    fn parse_ac_line_handles_description_with_parens() {
        let ac = parse_ac_line("- [x] AC1: Allow (paren) text (testID: 1)").unwrap();
        assert_eq!(ac.ac_label, "AC1");
        assert_eq!(ac.description, "Allow (paren) text");
        assert_eq!(ac.evidence, Some(Evidence::TestId("1".to_string())));
    }

    // ---- extract_ac_section ----

    #[test]
    fn extract_ac_section_returns_section_when_header_present() {
        let body = "## Summary\nFoo.\n\n## Acceptance Criteria\n- [x] AC1: First\n- [x] AC2: Second (testID: 1)\n\n## Test plan\n- [x] run tests\n";
        let section = extract_ac_section(body);
        assert!(section.contains("AC1: First"));
        assert!(section.contains("AC2: Second"));
        assert!(!section.contains("Test plan"));
        assert!(!section.contains("run tests"));
    }

    #[test]
    fn extract_ac_section_falls_back_to_whole_body() {
        let body = "- [x] AC1: First (testID: 1)";
        let section = extract_ac_section(body);
        assert!(section.contains("AC1: First"));
    }

    #[test]
    fn extract_ac_section_handles_acs_header() {
        let body = "## ACs\n- [x] AC1: First (testID: 1)\n";
        let section = extract_ac_section(body);
        assert!(section.contains("AC1: First"));
    }

    #[test]
    fn extract_ac_section_preserves_h3_subheadings_inside_h2_section() {
        // Regression for the lobster bug: a `### Task …` heading inside
        // `## Acceptance Criteria` (e.g., PRs that ship multiple tasks at
        // once) used to close the AC section prematurely, dropping every AC
        // in the trailing subheading. Same-or-higher headings (h2/h1) must
        // still end the section.
        let body = "\
## Summary
Lead-in.

## Acceptance Criteria

### Task alpha — Pulse shell
- [x] AC1: First alpha AC (testID: 1)
- [x] AC2: Second alpha AC (testID: 2)

### Task beta — Flow metrics dashboard
- [x] AC1: First beta AC (testID: 3)
- [x] AC2: Second beta AC (testID: 4)

## Test plan
- [x] run tests
";
        let section = extract_ac_section(body);
        // All four ACs across both subheadings must survive.
        assert!(section.contains("First alpha AC"));
        assert!(section.contains("Second alpha AC"));
        assert!(section.contains("First beta AC"));
        assert!(section.contains("Second beta AC"));
        // The h3 subheadings themselves should also be preserved (they
        // belong to the AC section body).
        assert!(section.contains("### Task alpha"));
        assert!(section.contains("### Task beta"));
        // The next h2 closes the section as before.
        assert!(!section.contains("Test plan"));
        assert!(!section.contains("run tests"));
    }

    #[test]
    fn extract_ac_section_stops_at_h2_or_higher() {
        // h1 headings (like a stray top-level divider inside the body)
        // must also close the section.
        let body = "\
## Acceptance Criteria

### Subsection
- [x] AC1: kept (testID: 1)

# Conclusion

- [x] AC2: dropped (testID: 2)
";
        let section = extract_ac_section(body);
        assert!(section.contains("AC1: kept"));
        assert!(!section.contains("AC2: dropped"));
    }

    // ---- verify_pr_acs_failures ----

    #[test]
    fn verify_pr_acs_passes_with_not_code_evidence() {
        let body = "## Acceptance Criteria\n- [x] AC1: Spec updated (not code: updated brain/bookmarks/specs/foo.md)\n";
        assert!(verify_pr_acs_failures(body).is_empty());
    }

    #[test]
    fn verify_pr_acs_error_message_mentions_not_code() {
        let body = "## Acceptance Criteria\n- [x] AC1: No evidence here\n";
        let failures = verify_pr_acs_failures(body);
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("not code"));
    }

    #[test]
    fn verify_pr_acs_passes_when_all_have_evidence() {
        let body = "## Acceptance Criteria\n- [x] AC1: Foo (🧪 testID: 1)\n- [x] AC2: Bar (not tested: design tokens)\n- [x] AC3: Baz (📄 not code: updated docs/systems/foo.md)\n";
        assert!(verify_pr_acs_failures(body).is_empty());
    }

    #[test]
    fn verify_pr_acs_blocks_one_missing_evidence() {
        let body = "## Acceptance Criteria\n- [x] AC1: Foo (testID: 1)\n- [x] AC2: Bar\n- [x] AC3: Baz (testID: 3)\n";
        let failures = verify_pr_acs_failures(body);
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("AC2"));
        assert!(failures[0].contains("missing evidence"));
    }

    #[test]
    fn verify_pr_acs_blocks_all_missing_evidence() {
        let body = "## Acceptance Criteria\n- [x] AC1: Foo\n- [x] AC2: Bar\n";
        let failures = verify_pr_acs_failures(body);
        assert_eq!(failures.len(), 2);
        assert!(failures[0].contains("AC1"));
        assert!(failures[1].contains("AC2"));
    }

    #[test]
    fn verify_pr_acs_ignores_unchecked_lines() {
        let body = "## Acceptance Criteria\n- [ ] AC1: Pending\n- [x] AC2: Done (testID: 1)\n";
        assert!(verify_pr_acs_failures(body).is_empty());
    }

    #[test]
    fn verify_pr_acs_skips_other_sections() {
        let body = "## Test plan\n- [x] AC1: Not really an AC\n\n## Acceptance Criteria\n- [x] AC1: Real AC (testID: 1)\n";
        assert!(verify_pr_acs_failures(body).is_empty());
    }

    // ---- task_description_acs / unchecked_task_ac_labels / ac_labels_in_pr_body ----

    #[test]
    fn unchecked_task_ac_labels_returns_only_unchecked() {
        let desc = "## Acceptance Criteria\n- [x] AC1: Done\n- [ ] AC2: Pending\n- [X] AC3: Also done\n- [ ] AC4: Also pending\n";
        let labels = unchecked_task_ac_labels(desc);
        assert_eq!(labels, vec!["AC2".to_string(), "AC4".to_string()]);
    }

    #[test]
    fn unchecked_task_ac_labels_empty_when_all_checked() {
        let desc = "## Acceptance Criteria\n- [x] AC1: Done\n- [X] AC2: Also done\n";
        assert!(unchecked_task_ac_labels(desc).is_empty());
    }

    #[test]
    fn ac_labels_in_pr_body_finds_all_labels() {
        let body = "## Acceptance Criteria\n- [x] AC1: Done (testID: 1)\n- [ ] AC2: Not done\n- [X] AC5: Also done\n";
        let labels = ac_labels_in_pr_body(body);
        assert_eq!(
            labels,
            vec!["AC1".to_string(), "AC2".to_string(), "AC5".to_string()]
        );
    }

    #[test]
    fn task_ac_labels_in_pr_body_scopes_combined_delivery_sections() {
        let body = "## Acceptance Criteria\n\
            ### Task alpha\n\
            - [x] AC1: Alpha implementation (testID: alpha)\n\
            ### Task beta\n\
            - [x] AC1: Beta implementation (testID: beta)\n";
        assert_eq!(
            task_ac_labels_in_pr_body("alpha", body),
            vec!["AC1".to_string()]
        );
        assert!(task_ac_labels_in_pr_body("missing", body).is_empty());
    }

    #[test]
    fn task_ac_labels_in_pr_body_uses_single_task_body_without_subsections() {
        let body = "## Acceptance Criteria\n- [x] AC1: Done (testID: 1)\n- [ ] AC2: Pending\n";
        assert_eq!(
            task_ac_labels_in_pr_body("alpha", body),
            vec!["AC1".to_string()]
        );
    }

    #[test]
    fn ac_parsers_accept_bold_labels() {
        let body = "## Acceptance Criteria\n- [x] **AC1**: Done (📄 not code: verified in the merged UI)\n";
        assert_eq!(
            task_description_acs(body),
            vec![("AC1".to_string(), "Done".to_string())]
        );
        assert_eq!(ac_labels_in_pr_body(body), vec!["AC1".to_string()]);
    }

    #[test]
    fn ac_labels_needing_new_pr_returns_uncovered_acs() {
        // AC1 unchecked but in PR body (mid-QA) — no new PR needed
        // AC5 unchecked and NOT in any PR body — new PR needed
        let unchecked = vec!["AC1".to_string(), "AC5".to_string()];
        let pr_body1 =
            "## Acceptance Criteria\n- [x] AC1: Done (testID: 1)\n- [x] AC2: Done (testID: 2)\n"
                .to_string();
        let needs_pr = ac_labels_needing_new_pr(&unchecked, &[pr_body1]);
        assert_eq!(needs_pr, vec!["AC5".to_string()]);
    }

    #[test]
    fn ac_labels_needing_new_pr_empty_when_all_covered() {
        let unchecked = vec!["AC1".to_string(), "AC2".to_string()];
        let pr_body1 =
            "## Acceptance Criteria\n- [x] AC1: Done (testID: 1)\n- [x] AC2: Done (testID: 2)\n"
                .to_string();
        assert!(ac_labels_needing_new_pr(&unchecked, &[pr_body1]).is_empty());
    }

    #[test]
    fn task_description_acs_extracts_both_checked_and_unchecked() {
        let desc =
            "**AC:**\n- [x] AC1: First thing\n- [ ] AC2: Second thing\n- [X] AC3: Third thing\n";
        let acs = task_description_acs(desc);
        assert_eq!(acs.len(), 3);
        assert_eq!(acs[0], ("AC1".to_string(), "First thing".to_string()));
        assert_eq!(acs[1], ("AC2".to_string(), "Second thing".to_string()));
        assert_eq!(acs[2], ("AC3".to_string(), "Third thing".to_string()));
    }

    #[test]
    fn task_description_acs_empty_when_no_acs() {
        assert!(task_description_acs("No ACs here.").is_empty());
    }

    #[test]
    fn task_description_acs_strips_trailing_evidence() {
        let desc = "- [x] AC1: Do the thing (🧪 testID: my-test)\n- [ ] AC2: Other thing (⚠️ not tested: manual)\n";
        let acs = task_description_acs(desc);
        assert_eq!(acs[0], ("AC1".to_string(), "Do the thing".to_string()));
        assert_eq!(acs[1], ("AC2".to_string(), "Other thing".to_string()));
    }

    #[test]
    fn task_description_acs_does_not_absorb_trailing_metadata_after_blank_line() {
        let desc = "## Acceptance Criteria\n\n- [ ] AC6: WS validation succeeds end-to-end.\n\n**Effort:** M. **Risk:** Med (auth boundary). **Deps:** none.\n";
        assert_eq!(
            task_description_acs(desc),
            vec![(
                "AC6".to_string(),
                "WS validation succeeds end-to-end.".to_string()
            )]
        );
    }

    #[test]
    fn delivery_ac_comparison_ignores_trailing_metadata_after_blank_line() {
        let task_acs = vec![(
            "AC6".to_string(),
            "WS validation succeeds end-to-end.".to_string(),
        )];
        let deliveries = vec![DeliveryPrEvidence {
            url: "https://github.com/org/repo/pull/633".to_string(),
            body: "## Acceptance Criteria\n\n- [x] AC6: WS validation succeeds end-to-end. (⚠️ not tested: staging is unavailable)\n\n**Effort:** M. **Risk:** Med (auth boundary). **Deps:** none.\n".to_string(),
            files: vec![],
        }];
        assert!(task_acs_vs_delivery_pr_failures("afe1056c", &task_acs, &deliveries).is_empty());
    }

    #[test]
    fn delivery_ac_comparison_ignores_terminal_sentence_period() {
        let task_acs = vec![("AC1".to_string(), "First thing".to_string())];
        let deliveries = vec![DeliveryPrEvidence {
            url: "https://github.com/org/repo/pull/622".to_string(),
            body: "## Acceptance Criteria\n\
                - [x] AC1: First thing. (📄 not code: verified in the merged UI)\n"
                .to_string(),
            files: vec![],
        }];
        assert!(task_acs_vs_delivery_pr_failures("696f2487", &task_acs, &deliveries).is_empty());
    }

    // ---- task_ac_vs_open_pr_failures ----

    #[test]
    fn task_ac_vs_open_pr_passes_when_all_acs_match_with_evidence() {
        let task_acs = vec![
            ("AC1".to_string(), "Do the thing".to_string()),
            ("AC2".to_string(), "Verify the result".to_string()),
        ];
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Do the thing (testID: test_do_thing)\n\
            - [x] AC2: Verify the result (not tested: manual verification)\n";
        let failures = task_ac_vs_open_pr_failures(
            "alpha",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert!(
            failures.is_empty(),
            "expected no failures, got: {failures:?}"
        );
    }

    #[test]
    fn delivery_pr_evidence_can_cover_acs_across_multiple_merged_prs() {
        let task_acs = vec![
            ("AC1".to_string(), "First slice is delivered".to_string()),
            ("AC2".to_string(), "Second slice is delivered".to_string()),
        ];
        let deliveries = vec![
            DeliveryPrEvidence {
                url: "https://github.com/org/repo/pull/10".to_string(),
                body: "## Acceptance Criteria\n- [x] AC1: First slice is delivered (pr: #10)"
                    .to_string(),
                files: vec!["src/first.rs".to_string()],
            },
            DeliveryPrEvidence {
                url: "https://github.com/org/repo/pull/11".to_string(),
                body:
                    "## Acceptance Criteria\n- [x] AC2: Second slice is delivered (sign-off: Tom)"
                        .to_string(),
                files: vec!["src/second.rs".to_string()],
            },
        ];
        let failures = task_acs_vs_delivery_pr_failures("task-1", &task_acs, &deliveries);
        assert!(
            failures.is_empty(),
            "expected aggregate coverage, got: {failures:?}"
        );
    }

    #[test]
    fn delivery_pr_evidence_requires_exact_text_and_evidence_somewhere() {
        let task_acs = vec![
            ("AC1".to_string(), "First slice is delivered".to_string()),
            ("AC2".to_string(), "Second slice is delivered".to_string()),
        ];
        let deliveries = vec![DeliveryPrEvidence {
            url: "https://github.com/org/repo/pull/10".to_string(),
            body: "## Acceptance Criteria\n\
                - [x] AC1: First slice changed\n\
                - [x] AC2: Second slice is delivered"
                .to_string(),
            files: vec![],
        }];
        let failures = task_acs_vs_delivery_pr_failures("task-1", &task_acs, &deliveries);
        assert_eq!(failures.len(), 2, "got: {failures:?}");
        assert!(failures.iter().any(|failure| failure.contains("AC1")));
        assert!(failures.iter().any(|failure| failure.contains("AC2")));
    }

    // ---- merged-delivery AC states (task d668dcab, AC1) ----

    /// The live delivery PR body of task `c62e8f4e` (`sindustries#1350`):
    /// AC1, AC2 and AC4 are carried as `- [ ]` — human operations steps whose
    /// owners sit outside the implementer — and AC3 is ticked with evidence.
    ///
    /// This is the fixture the Lobster's checklist was quoting verbatim:
    /// "AC1 missing from delivery PRs - include the AC with evidence in one of
    /// the implementation PRs" for AC1, AC2 and AC4, while the PR body carried
    /// all three.
    const LIVE_C62E8F4E_DELIVERY_BODY: &str = r#"## Acceptance Criteria

- [ ] AC1: the depot TLS keypair and CA published at `605305c5` are ROTATED and the old CA REVOKED — evidenced in this task thread with the rotation date, who performed it, the new certificate's validity window and public-key digest, the new key identifier, and the OLD keypair's fingerprint recorded for later checking.
- [ ] AC2: the old keypair is proven UNUSABLE, not merely rotated on paper — a TLS handshake to the live depot endpoint using the published key/cert pair from `605305c5` FAILS and the new pair succeeds (or the endpoint is decommissioned, evidenced), with the exact command and its output recorded in the thread.
- [x] AC3: credential-shaped content can no longer be published by ANY path — the publish path REFUSES a commit carrying a PEM `-----BEGIN ... PRIVATE KEY-----` block (content, not only `.openclaw/` path prefixes), with a test that FAILS when the refusal is removed; this extends `b96af03b` AC2 and covers the gitleaks finding on the exposing PR ("gitleaks secret scan: failure", "merge gate: failure") that merged anyway. (🧪 testID: Contract test for the publish guard CI job — refuses a staged PEM private key and drops it from the index, refuses a pushed history carrying one, and the suite FAILS when the content refusal is removed from the guard)
- [ ] AC4: a GitHub Support request has been filed by a repo owner to purge the unreachable objects at `605305c5` (a retained blob in a public repo cannot be removed by rewriting main) — the ticket reference and GitHub's response recorded in this thread.
"#;

    /// The same four ACs as task `c62e8f4e`'s own description (no evidence
    /// annotations there — the evidence lives in the delivery PR).
    fn live_c62e8f4e_task_acs() -> Vec<(String, String)> {
        vec![
            (
                "AC1".to_string(),
                "the depot TLS keypair and CA published at `605305c5` are ROTATED and the old CA REVOKED — evidenced in this task thread with the rotation date, who performed it, the new certificate's validity window and public-key digest, the new key identifier, and the OLD keypair's fingerprint recorded for later checking.".to_string(),
            ),
            (
                "AC2".to_string(),
                "the old keypair is proven UNUSABLE, not merely rotated on paper — a TLS handshake to the live depot endpoint using the published key/cert pair from `605305c5` FAILS and the new pair succeeds (or the endpoint is decommissioned, evidenced), with the exact command and its output recorded in the thread.".to_string(),
            ),
            (
                "AC3".to_string(),
                "credential-shaped content can no longer be published by ANY path — the publish path REFUSES a commit carrying a PEM `-----BEGIN ... PRIVATE KEY-----` block (content, not only `.openclaw/` path prefixes), with a test that FAILS when the refusal is removed; this extends `b96af03b` AC2 and covers the gitleaks finding on the exposing PR (\"gitleaks secret scan: failure\", \"merge gate: failure\") that merged anyway.".to_string(),
            ),
            (
                "AC4".to_string(),
                "a GitHub Support request has been filed by a repo owner to purge the unreachable objects at `605305c5` (a retained blob in a public repo cannot be removed by rewriting main) — the ticket reference and GitHub's response recorded in this thread.".to_string(),
            ),
        ]
    }

    fn live_c62e8f4e_delivery() -> Vec<DeliveryPrEvidence> {
        vec![DeliveryPrEvidence {
            url: "https://github.com/Stoffer-Industries/sindustries/pull/1350".to_string(),
            body: LIVE_C62E8F4E_DELIVERY_BODY.to_string(),
            files: vec![],
        }]
    }

    /// AC1 of task `d668dcab`: an AC whose text is PRESENT in the delivery PR
    /// body but unticked is reported as "present but not ticked in &lt;PR&gt;",
    /// with the next action "tick it with its evidence, or record that it is a
    /// human operations step" — NOT as absent, and NOT with the old
    /// implementer-facing message.
    #[test]
    fn present_but_unticked_ac_is_reported_as_present_not_as_absent() {
        let failures = task_acs_vs_delivery_pr_failures(
            "c62e8f4e-3b2b-4798-9cc0-9ade97437589",
            &live_c62e8f4e_task_acs(),
            &live_c62e8f4e_delivery(),
        );
        for label in ["AC1", "AC2", "AC4"] {
            assert!(
                failures
                    .iter()
                    .any(|f| f.contains(&format!("{label} present but not ticked in "))),
                "{label} is present-but-unticked in the delivery body and must be reported as such: {failures:?}"
            );
            assert!(
                failures
                    .iter()
                    .any(|f| f.contains(&format!("{label} present but not ticked in "))
                        && f.contains("tick it with its evidence, or record that it is a human operations step")),
                "{label} must carry the human-operations-step next action: {failures:?}"
            );
        }
        assert!(
            !failures.iter().any(|f| f.contains("absent from the delivery PR")),
            "a present-but-unticked AC is not absent: {failures:?}"
        );
        assert!(
            !failures.iter().any(|f| f.contains("missing from delivery PRs")),
            "the old gate message must not survive for a present-but-unticked AC: {failures:?}"
        );
        // AC3 is ticked with evidence in the delivery body, so it is not a
        // failure at all: exactly the three human operations steps fail.
        assert_eq!(failures.len(), 3, "got: {failures:?}");
    }

    /// The other state: an AC with no text in the delivery body is ABSENT, and
    /// the next action is the implementer's.
    #[test]
    fn an_absent_ac_is_reported_as_absent_from_the_delivery_pr() {
        let mut task_acs = live_c62e8f4e_task_acs();
        task_acs.push((
            "AC5".to_string(),
            "a criterion the delivery never carried at all".to_string(),
        ));
        let failures = task_acs_vs_delivery_pr_failures(
            "c62e8f4e-3b2b-4798-9cc0-9ade97437589",
            &task_acs,
            &live_c62e8f4e_delivery(),
        );
        assert!(
            failures.iter().any(|f| f.contains(
                "AC5 absent from the delivery PR — include the AC with evidence in one of the implementation PRs."
            )),
            "an AC with no text in the body is absent and owes the implementer an action: {failures:?}"
        );
        assert!(
            !failures.iter().any(|f| f.contains("AC5 present but not ticked")),
            "AC5 is not present at all, so it cannot be present-but-unticked: {failures:?}"
        );
        assert_eq!(failures.len(), 4, "got: {failures:?}");
    }

    /// The two states name two different next actions. This is the property
    /// that makes the two messages worth having: the old single message sent
    /// a human operations step back to the implementer on every pass.
    #[test]
    fn the_two_delivery_states_name_different_next_actions() {
        let mut task_acs = live_c62e8f4e_task_acs();
        task_acs.push((
            "AC5".to_string(),
            "a criterion the delivery never carried at all".to_string(),
        ));
        let failures = task_acs_vs_delivery_pr_failures(
            "c62e8f4e-3b2b-4798-9cc0-9ade97437589",
            &task_acs,
            &live_c62e8f4e_delivery(),
        );
        let unticked = failures
            .iter()
            .find(|f| f.contains("AC1 present but not ticked"))
            .expect("AC1 is present but unticked");
        let absent = failures
            .iter()
            .find(|f| f.contains("AC5 absent from the delivery PR"))
            .expect("AC5 is absent from the delivery body");
        assert_ne!(unticked, absent);
        assert!(
            unticked.contains("human operations step") && absent.contains("implementation PRs"),
            "the two states must name two different next actions: {failures:?}"
        );
    }

    #[test]
    fn task_ac_vs_open_pr_blocks_on_text_mismatch() {
        let task_acs = vec![("AC1".to_string(), "Do the thing".to_string())];
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Do the other thing (testID: test_do_thing)\n";
        let failures = task_ac_vs_open_pr_failures(
            "alpha",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("text altered"), "got: {}", failures[0]);
    }

    #[test]
    fn task_ac_vs_open_pr_blocks_on_missing_ac() {
        let task_acs = vec![
            ("AC1".to_string(), "Do the thing".to_string()),
            ("AC2".to_string(), "Extra requirement".to_string()),
        ];
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Do the thing (testID: test_do_thing)\n";
        let failures = task_ac_vs_open_pr_failures(
            "alpha",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert_eq!(failures.len(), 1);
        assert!(
            failures[0].contains("AC2") && failures[0].contains("missing"),
            "got: {}",
            failures[0]
        );
    }

    #[test]
    fn task_ac_vs_open_pr_blocks_on_missing_evidence() {
        let task_acs = vec![("AC1".to_string(), "Do the thing".to_string())];
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Do the thing\n";
        let failures = task_ac_vs_open_pr_failures(
            "alpha",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert_eq!(failures.len(), 1);
        assert!(
            failures[0].contains("missing evidence"),
            "got: {}",
            failures[0]
        );
    }

    #[test]
    fn delivery_ac_matching_accepts_wrapped_markdown_and_code_spans() {
        let task_acs = vec![
            (
                "AC1".to_string(),
                "All three staging Fly workflows and gymtrack-mcp-deploy include root package-lock.json; MCP includes root package.json.".to_string(),
            ),
            (
                "AC2".to_string(),
                "A dependency-input fixture check proves lockfile-only changes select all four affected deployments and unrelated docs do not select them.".to_string(),
            ),
        ];
        let body = "## Acceptance Criteria\n\
            - [x] AC1: All three staging Fly workflows and `gymtrack-mcp-deploy`\n\
              include root package-lock.json; MCP includes root package.json.\n\
              (🧪 testID: fly-deploy-trigger-paths > static assertions)\n\
            - [x] AC2: A dependency-input fixture check proves lockfile-only changes\n\
              select all four affected deployments and unrelated docs do not\n\
              select them. (🧪 testID: fly-deploy-trigger-paths > synthetic event assertions)";
        let deliveries = vec![DeliveryPrEvidence {
            url: "https://github.com/org/repo/pull/677".to_string(),
            body: body.to_string(),
            files: vec![],
        }];
        assert!(task_acs_vs_delivery_pr_failures("task-1", &task_acs, &deliveries).is_empty());
    }

    #[test]
    fn mechanical_evidence_accepts_external_ci_job_citation_for_qa() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: CI runs the checks (🧪 testID: budget-api-unit CI job — domain and mobile checks)";
        let failures = mechanical_evidence_failures(
            "task-1",
            &single_ac("AC1", "CI runs the checks"),
            body,
            &[],
        );
        assert!(failures.is_empty(), "external CI evidence must be Ash-owned: {failures:?}");
    }

    // ---- Multi-claim AC coverage (PR #1161 AC3 regression) ----

    #[test]
    fn ac_claims_pr_body_content_recognises_the_incident_wording() {
        assert!(ac_claims_pr_body_content(
            "CI and the relevant local/API/deployment contract checks are green, and the PR body contains concise evidence without exposing credentials."
        ));
        assert!(ac_claims_pr_body_content("The PR description must not leak secrets"));
        assert!(!ac_claims_pr_body_content("CI and the relevant contract checks are green."));
    }

    #[test]
    fn is_pr_body_scan_citation_recognises_the_dedicated_check_only() {
        assert!(is_pr_body_scan_citation("secret-scan-pr-body CI job"));
        assert!(is_pr_body_scan_citation("secret scan (PR body) CI job"));
        assert!(!is_pr_body_scan_citation("budget-api unit + domain/mobile checks CI job"));
        assert!(!is_pr_body_scan_citation("gitleaks CI job"));
    }

    #[test]
    fn mechanical_evidence_rejects_a_generic_ci_job_for_a_pr_body_claim() {
        // The exact incident shape: AC3 on task 7e70591b / PR #1161. The AC
        // makes two claims (CI green AND the PR body is credential-free);
        // the implementer cited one CI job name, which proves only the
        // first half.
        let body = "## Acceptance Criteria\n\
            - [x] AC1: CI and the relevant local/API/deployment contract checks are green, and the PR body contains concise evidence without exposing credentials. (testID: budget-api unit + domain/mobile checks CI job — green)";
        let task_acs = single_ac(
            "AC1",
            "CI and the relevant local/API/deployment contract checks are green, and the PR body contains concise evidence without exposing credentials.",
        );
        let failures = mechanical_evidence_failures("task-1", &task_acs, body, &[]);
        assert_eq!(failures.len(), 1, "expected exactly one failure: {failures:?}");
        assert!(failures[0].contains("AC1"));
        assert!(failures[0].contains("secret-scan-pr-body"));
    }

    #[test]
    fn mechanical_evidence_rejects_the_exact_pr_1161_body_text() {
        // Verbatim from the merged PR #1161 body (task 7e70591b AC3), fetched
        // live via `gh pr view 1161 --json body` on 2026-12-08: the em-dash
        // suffix is real production prose, not a simplified test fixture.
        let body = "## Acceptance Criteria\n\
            - [x] AC3: CI and the relevant local/API/deployment contract checks are green, and the PR body contains concise evidence without exposing credentials. (testID: budget-api unit + domain/mobile checks CI job — npm ci lockfile sync + apps/budget-mobile typecheck against the regenerated lockfile)";
        let task_acs = single_ac(
            "AC3",
            "CI and the relevant local/API/deployment contract checks are green, and the PR body contains concise evidence without exposing credentials.",
        );
        let failures = mechanical_evidence_failures("task-7e70591b", &task_acs, body, &[]);
        assert_eq!(
            failures.len(),
            1,
            "the real merged PR #1161 AC3 citation must be rejected: {failures:?}"
        );
        assert!(failures[0].contains("AC3"));
        assert!(failures[0].contains("secret-scan-pr-body"));
    }

    #[test]
    fn mechanical_evidence_accepts_the_dedicated_pr_body_scan_citation() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: CI and the relevant local/API/deployment contract checks are green, and the PR body contains concise evidence without exposing credentials. (testID: secret-scan-pr-body CI job)";
        let task_acs = single_ac(
            "AC1",
            "CI and the relevant local/API/deployment contract checks are green, and the PR body contains concise evidence without exposing credentials.",
        );
        let failures = mechanical_evidence_failures("task-1", &task_acs, body, &[]);
        assert!(failures.is_empty(), "the dedicated PR-body scan citation must satisfy the body claim: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_pr_body_claim_rule_does_not_affect_ordinary_acs() {
        // An AC with no PR-body/description claim is unaffected by this
        // rule — a plain CI job citation still passes exactly as before.
        let body = "## Acceptance Criteria\n\
            - [x] AC1: CI and the relevant contract checks are green. (testID: budget-api unit CI job)";
        let task_acs = single_ac("AC1", "CI and the relevant contract checks are green.");
        let failures = mechanical_evidence_failures("task-1", &task_acs, body, &[]);
        assert!(failures.is_empty(), "an AC with no PR-body claim must not be affected: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_pr_body_claim_tolerates_non_testid_evidence() {
        // `not tested`, `not code`, `pr:` and `sign-off` are already
        // explicit human judgement calls or cross-references, not a claim
        // that an automated check covers something it cannot see — the new
        // rule must not touch them.
        for annotation in [
            "(not tested: reviewed the PR body manually, no credentials present)",
            "(not code: reviewed the PR body manually)",
            "(pr: #42)",
            "(sign-off: Tom)",
        ] {
            let body = format!(
                "## Acceptance Criteria\n- [x] AC1: The PR body contains concise evidence without exposing credentials. {annotation}"
            );
            let task_acs = single_ac(
                "AC1",
                "The PR body contains concise evidence without exposing credentials.",
            );
            let failures = mechanical_evidence_failures("task-1", &task_acs, &body, &[]);
            assert!(
                failures.is_empty(),
                "annotation {annotation:?} must not be rejected by the PR-body rule: {failures:?}"
            );
        }
    }

    #[test]
    fn task_ac_vs_open_pr_handles_multi_task_body() {
        // Regression for the lobster bug: when a PR body's AC section contains
        // two `### Task <id>` subsections, each task's HashMap should only see
        // its own subsection. Without scoping, AC labels collide and the
        // second subsection's text silently overwrites the first.
        let body = "## Acceptance Criteria\n\
            ### Task alpha — Pulse shell scaffold\n\
            - [x] AC1: Pulse loads at a single URL and renders a persistent tab bar (testID: pulse-shells-tab-bar)\n\
            - [x] AC2: Tab bar shows Tasks, Bookmarks, and Flow metrics tabs (testID: pulse-shells-tabs-render)\n\
            ### Task beta — Flow metrics dashboard\n\
            - [x] AC1: Dashboard shows cycle time (median and p90) for tasks completed (testID: flow-metrics-cycle-time)\n\
            - [x] AC2: Dashboard is reachable from the Flow metrics tab (testID: flow-metrics-reachable)\n";
        let alpha_acs = vec![
            (
                "AC1".to_string(),
                "Pulse loads at a single URL and renders a persistent tab bar".to_string(),
            ),
            (
                "AC2".to_string(),
                "Tab bar shows Tasks, Bookmarks, and Flow metrics tabs".to_string(),
            ),
        ];
        let beta_acs = vec![
            (
                "AC1".to_string(),
                "Dashboard shows cycle time (median and p90) for tasks completed".to_string(),
            ),
            (
                "AC2".to_string(),
                "Dashboard is reachable from the Flow metrics tab".to_string(),
            ),
        ];
        let alpha_failures = task_ac_vs_open_pr_failures(
            "alpha",
            &alpha_acs,
            body,
            "https://github.com/org/repo/pull/185",
        );
        assert!(
            alpha_failures.is_empty(),
            "expected alpha to pass, got: {alpha_failures:?}"
        );
        let beta_failures = task_ac_vs_open_pr_failures(
            "beta",
            &beta_acs,
            body,
            "https://github.com/org/repo/pull/185",
        );
        assert!(
            beta_failures.is_empty(),
            "expected beta to pass, got: {beta_failures:?}"
        );
    }

    #[test]
    fn task_ac_vs_open_pr_falls_back_when_no_subsection_heading() {
        // Single-task PR body — no `### Task <id>` headings anywhere. The whole
        // AC section is implicitly one subsection for this task, matching the
        // pre-#183 behavior that single-task deliveries relied on.
        let task_acs = vec![
            ("AC1".to_string(), "Do the thing".to_string()),
            ("AC2".to_string(), "Verify the result".to_string()),
        ];
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Do the thing (testID: test_do_thing)\n\
            - [x] AC2: Verify the result (not tested: manual verification)\n";
        let failures = task_ac_vs_open_pr_failures(
            "anything",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert!(
            failures.is_empty(),
            "expected no failures, got: {failures:?}"
        );
    }

    #[test]
    fn task_ac_vs_open_pr_reports_missing_when_no_matching_subsection() {
        // PR body has a `### Task <other_id>` subsection but no subsection for
        // this task's id. The function should report every task AC as missing
        // rather than silently passing or borrowing from the sibling subsection.
        let task_acs = vec![
            ("AC1".to_string(), "Do the thing".to_string()),
            ("AC2".to_string(), "Do the other thing".to_string()),
        ];
        let body = "## Acceptance Criteria\n\
            ### Task other — something else\n\
            - [x] AC1: Other-task text (testID: test_other)\n\
            - [x] AC2: Other-task second thing (testID: test_other_two)\n";
        let failures = task_ac_vs_open_pr_failures(
            "alpha",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert_eq!(failures.len(), 2, "got: {failures:?}");
        assert!(
            failures.iter().all(|f| f.contains("missing")),
            "expected missing-AC failures, got: {failures:?}"
        );
        assert!(
            failures.iter().any(|f| f.contains("AC1")),
            "expected AC1 in failures, got: {failures:?}"
        );
        assert!(
            failures.iter().any(|f| f.contains("AC2")),
            "expected AC2 in failures, got: {failures:?}"
        );
    }

    #[test]
    fn task_ac_vs_open_pr_isolates_text_per_subsection() {
        // Same `AC1` label appears in both subsections with intentionally
        // different texts. Calling for task `alpha` should match alpha's text,
        // calling for task `beta` should match beta's — proving there's no
        // collision leaking across subsections.
        let body = "## Acceptance Criteria\n\
            ### Task alpha\n\
            - [x] AC1: Alpha-specific AC1 text (testID: alpha_ac1)\n\
            ### Task beta\n\
            - [x] AC1: Beta-specific AC1 text (testID: beta_ac1)\n";
        let alpha_acs = vec![("AC1".to_string(), "Alpha-specific AC1 text".to_string())];
        let beta_acs = vec![("AC1".to_string(), "Beta-specific AC1 text".to_string())];

        let alpha_failures = task_ac_vs_open_pr_failures(
            "alpha",
            &alpha_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert!(
            alpha_failures.is_empty(),
            "expected alpha to match its own AC1, got: {alpha_failures:?}"
        );

        let beta_failures = task_ac_vs_open_pr_failures(
            "beta",
            &beta_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert!(
            beta_failures.is_empty(),
            "expected beta to match its own AC1, got: {beta_failures:?}"
        );

        // Cross-check: if a caller is keyed on `alpha` but the task description
        // contains beta's text, the function should report a text-mismatch
        // failure rather than borrowing alpha's text. This proves the HashMap
        // is correctly scoped.
        let cross_acs = vec![("AC1".to_string(), "Beta-specific AC1 text".to_string())];
        let cross_failures = task_ac_vs_open_pr_failures(
            "alpha",
            &cross_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert_eq!(
            cross_failures.len(),
            1,
            "expected one cross-subsection mismatch, got: {cross_failures:?}"
        );
        assert!(
            cross_failures[0].contains("text altered"),
            "got: {}",
            cross_failures[0]
        );
    }

    #[test]
    fn task_ac_vs_open_pr_matches_full_uuid_section_heading() {
        // Production task ids are full UUIDs (`e2e647b1-16d5-4b93-a92a-ac944b8bb48d`)
        // but the PR body convention in agents/skills/dev/pr-open/SKILL.md uses the
        // 8-char short prefix in `### Task <id>` headings. The function must match
        // either form, otherwise the lobster's `verify-delivery` gate falsely reports
        // "AC1 missing from open PR" for every AC when the PR body uses short prefixes
        // (which is the convention everywhere in our repo).
        let body = "## Acceptance Criteria\n\
            ### Task e2e647b1 — Flow metrics dashboard\n\
            - [x] AC1: Dashboard shows cycle time (median and p90) (testID: flow_metrics_cycle_time)\n\
            - [x] AC2: Dashboard shows weekly throughput (testID: flow_metrics_throughput)\n";
        let task_acs = vec![
            (
                "AC1".to_string(),
                "Dashboard shows cycle time (median and p90)".to_string(),
            ),
            (
                "AC2".to_string(),
                "Dashboard shows weekly throughput".to_string(),
            ),
        ];
        let failures = task_ac_vs_open_pr_failures(
            "e2e647b1-16d5-4b93-a92a-ac944b8bb48d",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert!(
            failures.is_empty(),
            "expected full-UUID task id to match short-prefix heading, got: {failures:?}"
        );
    }

    #[test]
    fn task_ac_vs_open_pr_matches_full_uuid_section_heading_with_uuid_in_heading() {
        // Same regression as above but with a `### Task <full-uuid>` heading — proves
        // the equality check still works when the heading uses the same full UUID
        // the caller passes in.
        let body = "## Acceptance Criteria\n\
            ### Task e2e647b1-16d5-4b93-a92a-ac944b8bb48d — Flow metrics dashboard\n\
            - [x] AC1: Dashboard shows cycle time (median and p90) (testID: flow_metrics_cycle_time)\n";
        let task_acs = vec![(
            "AC1".to_string(),
            "Dashboard shows cycle time (median and p90)".to_string(),
        )];
        let failures = task_ac_vs_open_pr_failures(
            "e2e647b1-16d5-4b93-a92a-ac944b8bb48d",
            &task_acs,
            body,
            "https://github.com/org/repo/pull/1",
        );
        assert!(
            failures.is_empty(),
            "expected full-UUID heading to match full-UUID task id, got: {failures:?}"
        );
    }

    // ---- mechanical_evidence_failures (task 5e35dc25 PR #1) ----

    fn single_ac(label: &str, text: &str) -> Vec<(String, String)> {
        vec![(label.to_string(), text.to_string())]
    }

    #[test]
    fn mechanical_evidence_testid_file_path_in_diff_passes() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Cited test file lives in the PR diff (\u{1f9ea} testID: tests/foo.test.ts)\n";
        let files = vec!["tests/foo.test.ts".to_string()];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Cited test file lives in the PR diff"),
            body,
            &files,
        );
        assert!(failures.is_empty(), "expected pass, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_leaves_ui_semantics_to_ash() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: The detail screen renders the owner reason (\u{1f9ea} testID: apps/tasks/src/components/AttentionOwnersPanel.test.jsx)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "The detail screen renders the owner reason"),
            body,
            &["apps/tasks/src/components/AttentionOwnersPanel.test.jsx".to_string()],
        );
        assert!(
            failures.is_empty(),
            "mechanical gate must not classify UI language: {failures:?}"
        );
    }

    #[test]
    fn mechanical_evidence_testid_file_path_not_in_diff_fails() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Cited test file lives in the PR diff (\u{1f9ea} testID: tests/foo.test.ts)\n";
        let files = vec!["tests/bar.test.ts".to_string()];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Cited test file lives in the PR diff"),
            body,
            &files,
        );
        assert_eq!(failures.len(), 1, "got: {failures:?}");
        assert!(
            failures[0].contains("tests/foo.test.ts"),
            "failure must name the cited file: {failures:?}"
        );
        assert!(
            failures[0].contains("not in the merged PR diff"),
            "failure must reference the diff: {failures:?}"
        );
    }

    #[test]
    fn mechanical_evidence_testid_suffix_path_match_passes() {
        // PR file `apps/gymtrack/tests/foo.test.ts` should match the cited
        // suffix `foo.test.ts` (path-equality on basename).
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Cited test file lives in the PR diff (\u{1f9ea} testID: foo.test.ts)\n";
        let files = vec!["apps/gymtrack/tests/foo.test.ts".to_string()];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Cited test file lives in the PR diff"),
            body,
            &files,
        );
        assert!(failures.is_empty(), "expected suffix match, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_line_citation_checks_stable_file_not_current_line() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Historical test citation (testID: tests/foo.test.ts#L78-100)\n";
        let files = vec!["tests/foo.test.ts".to_string()];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Historical test citation"),
            body,
            &files,
        );
        assert!(
            failures.is_empty(),
            "expected stable file check, got: {failures:?}"
        );
    }

    #[test]
    fn mechanical_evidence_testid_test_name_is_deferred_to_ci_and_qa() {
        // Cited test names are execution evidence for CI/Ash. The lobster
        // validates the PR-body shape but must not run the name against its
        // local checkout, which may not be the PR's merge commit.
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Cited test name runs (\u{1f9ea} testID: my_test_name)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Cited test name runs"),
            body,
            &[],
        );
        assert!(failures.is_empty(), "expected pass, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_not_tested_file_path_in_diff_passes() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Manual-only test (\u{26a0}\u{fe0f} not tested: apps/ash/src/verify.ts)\n";
        let files = vec!["apps/ash/src/verify.ts".to_string()];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Manual-only test"),
            body,
            &files,
        );
        assert!(failures.is_empty(), "expected pass, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_not_tested_file_path_is_explanatory_prose() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Manual-only test (\u{26a0}\u{fe0f} not tested: apps/ash/src/verify.ts)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Manual-only test"),
            body,
            &[],
        );
        assert!(
            failures.is_empty(),
            "expected explicit exception, got: {failures:?}"
        );
    }

    #[test]
    fn mechanical_evidence_not_tested_free_text_reason_passes() {
        // Free-text reason (no slash, no test extension) — mechanical
        // surface treats it as a description, not a file path. Whether the
        // exception is acceptable for a UI flow belongs to Ash's reasoning.
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Drag requires manual browser QA (\u{26a0}\u{fe0f} not tested: drag requires manual browser QA)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Drag requires manual browser QA"),
            body,
            &[],
        );
        assert!(failures.is_empty(), "expected pass, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_not_code_always_passes() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Spec only (\u{1f4c4} not code: updated docs/systems/ash.md)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Spec only"),
            body,
            &[],
        );
        assert!(failures.is_empty(), "expected pass, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_pr_reference_hash_passes() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Covered by sibling PR (\u{1f517} pr: #216)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Covered by sibling PR"),
            body,
            &[],
        );
        assert!(failures.is_empty(), "expected pass, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_pr_reference_url_passes() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Covered by external doc (pr: https://example.com/docs/foo.md)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Covered by external doc"),
            body,
            &[],
        );
        assert!(failures.is_empty(), "expected pass, got: {failures:?}");
    }

    #[test]
    fn mechanical_evidence_pr_file_reference_ignores_explanatory_prose() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Tech design is documented (pr: docs/specs/design.md on this same branch, Tom sign-off requested)\n";
        let files = vec!["docs/specs/design.md".to_string()];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Tech design is documented"),
            body,
            &files,
        );
        assert!(
            failures.is_empty(),
            "expected first-token path check, got: {failures:?}"
        );
    }

    #[test]
    fn mechanical_evidence_pr_reference_file_path_not_in_diff_fails() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Covered by edited file (pr: apps/ash/src/verify.ts)\n";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &single_ac("AC1", "Covered by edited file"),
            body,
            &[],
        );
        assert_eq!(failures.len(), 1, "got: {failures:?}");
        assert!(
            failures[0].contains("apps/ash/src/verify.ts"),
            "failure must name the cited file"
        );
    }

    #[test]
    fn mechanical_evidence_mixed_pass_fail_across_multiple_acs() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: Cited test file lives in the PR diff (\u{1f9ea} testID: tests/foo.test.ts)\n\
            - [x] AC2: Cited test file does NOT live in the PR diff (\u{1f9ea} testID: tests/missing.test.ts)\n\
            - [x] AC3: Spec only (\u{1f4c4} not code: updated docs)\n";
        let files = vec!["tests/foo.test.ts".to_string()];
        let task_acs = vec![
            (
                "AC1".to_string(),
                "Cited test file lives in the PR diff".to_string(),
            ),
            (
                "AC2".to_string(),
                "Cited test file does NOT live in the PR diff".to_string(),
            ),
            ("AC3".to_string(), "Spec only".to_string()),
        ];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &task_acs,
            body,
            &files,
        );
        assert_eq!(failures.len(), 1, "expected one failure, got: {failures:?}");
        assert!(
            failures[0].contains("AC2") && failures[0].contains("tests/missing.test.ts"),
            "failure must pinpoint AC2"
        );
    }

    #[test]
    fn mechanical_evidence_subsection_scoping_only_checks_current_task() {
        // Sibling task's AC cites a file that is in the PR diff — but a
        // different subsection should not be checked against this task.
        let body = "## Acceptance Criteria\n\
            ### Task 5e35dc25 \u{2014} Current task\n\
            - [x] AC1: Cited test file lives in the PR diff (\u{1f9ea} testID: tests/foo.test.ts)\n\
            ### Task aabbccdd \u{2014} Sibling task\n\
            - [x] AC1: Sibling test file (\u{1f9ea} testID: tests/sibling.test.ts)\n";
        let files = vec!["tests/foo.test.ts".to_string()];
        let task_acs = vec![(
            "AC1".to_string(),
            "Cited test file lives in the PR diff".to_string(),
        )];
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &task_acs,
            body,
            &files,
        );
        assert!(
            failures.is_empty(),
            "sibling AC must not be checked against this task: {failures:?}"
        );
    }

    #[test]
    fn mechanical_evidence_no_task_acs_returns_empty() {
        let body = "## Acceptance Criteria\n\
            - [x] AC1: anything";
        let failures = mechanical_evidence_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &[],
            body,
            &[],
        );
        assert!(failures.is_empty(), "no-task-ACs short-circuit failed");
    }

    /// The `pr-open` skill documents the AC evidence formats an agent may
    /// write. Those examples are only correct if the parser accepts them, so
    /// this test reads the skill itself and holds its examples to the parser
    /// rather than trusting either the prose or a copy in this test.
    ///
    /// The rule this pins is the one that cost us real bounces: the skill
    /// used to forbid *all* nested parentheses in an annotation and to
    /// prescribe a flattened test id instead, on the belief that a nested
    /// `)` truncated the capture. That belief was already false when it was
    /// written — `parse_evidence` has allowed one level of nested
    /// parentheses since `d9a9b254` (2026-09-14) — so the guidance sent
    /// agents to rewrite real test titles such as
    /// `real client header set (no Bearer, no cookie)` into a form that
    /// matches no test CI actually ran.
    #[test]
    fn pr_open_skill_examples_parse_as_documented() {
        fn examples_labelled(text: &str, label: &str) -> Vec<String> {
            let mut examples = Vec::new();
            for line in text.lines() {
                if !line.trim().contains(label) {
                    continue;
                }
                let mut rest = line;
                while let Some(open) = rest.find('`') {
                    rest = &rest[open + 1..];
                    let Some(close) = rest.find('`') else {
                        break;
                    };
                    let candidate = &rest[..close];
                    if candidate.starts_with("AC1:") && candidate.contains("testID:") {
                        examples.push(candidate.to_string());
                    }
                    rest = &rest[close + 1..];
                }
            }
            examples
        }

        let skill = include_str!("../../../skills/dev/pr-open/SKILL.md");
        let valid = examples_labelled(skill, "**Correct:**");
        assert!(
            !valid.is_empty(),
            "no valid pr-open examples found — the contract would pass vacuously"
        );
        for ac_text in valid {
            assert!(
                parse_evidence(&ac_text).is_some(),
                "the pr-open skill presents this example as valid, but the parser rejects it: {ac_text}"
            );
        }
    }

    /// Two levels of nested parentheses are NOT accepted, and the skill says
    /// so. Pin the failure so the documented boundary is the real one.
    #[test]
    fn pr_open_skill_two_level_nesting_is_rejected_as_documented() {
        let skill = include_str!("../../../skills/dev/pr-open/SKILL.md");
        let invalid: Vec<_> = skill
            .lines()
            .filter(|line| line.trim().contains("**Breaks:**"))
            .filter_map(|line| {
                let start = line.find('`')?;
                let after = &line[start + 1..];
                let end = after.find('`')?;
                let candidate = &after[..end];
                (candidate.starts_with("AC1:") && candidate.contains("testID:"))
                    .then(|| candidate.to_string())
            })
            .collect();
        assert!(
            !invalid.is_empty(),
            "no invalid pr-open examples found — the contract would pass vacuously"
        );
        for ac_text in invalid {
            assert!(
                parse_evidence(&ac_text).is_none(),
                "the pr-open skill presents this example as broken, but the parser accepts it: {ac_text}"
            );
        }
    }

    /// A parenthetical in the AC *sentence* is fine, provided the PR copies
    /// the sentence verbatim. The annotation is anchored at the end of the
    /// line, so the sentence's own parentheses do not swallow it. What
    /// breaks is not the evidence but the text comparison: a PR that drops
    /// or rewrites the sentence's parenthetical is reported as "text
    /// altered". The skill says to copy the sentence verbatim; pin the
    /// behaviour that makes that advice true.
    #[test]
    fn pr_open_skill_parenthetical_in_ac_text_keeps_the_annotation() {
        let ac_text =
            "The calendar renders ten columns labelled by date (ten, exactly). (🧪 testID: cal-render)";
        assert!(
            matches!(parse_evidence(ac_text), Some(Evidence::TestId(ref id)) if id == "cal-render"),
            "a parenthetical in the AC sentence must not swallow the trailing annotation"
        );

        // The same sentence with the parenthetical dropped is a text
        // alteration, not an evidence problem.
        let task_acs = vec![(
            "AC1".to_string(),
            "The calendar renders ten columns labelled by date (ten, exactly).".to_string(),
        )];
        let body = "## Acceptance Criteria\n\
            - [x] AC1: The calendar renders ten columns labelled by date. (🧪 testID: cal-render)";
        let failures = task_acs_vs_delivery_pr_failures(
            "5e35dc25-aed5-4064-8f11-a99413d18612",
            &task_acs,
            &[DeliveryPrEvidence {
                url: "https://github.com/Stoffer-Industries/sindustries/pull/0".to_string(),
                body: body.to_string(),
                files: Vec::new(),
            }],
        );
        assert!(
            failures.iter().any(|f| f.contains("text altered")),
            "dropping the sentence's parenthetical must be reported as a text alteration: {failures:?}"
        );
    }

    // ---- prose AC forms (task 6bf6e9a4, Ash's approvalTokenVacuity
    // family) ----

    /// The five acceptance criteria of task `7a24c653`, verbatim as that
    /// task writes them: prose bullets (`- ACn. ...`), NOT the canonical
    /// checkbox form. AC4's text is the load-bearing one - it is the AC
    /// whose own subject is "paste BEFORE/AFTER [command] output ... in
    /// the PR body", the shape `is_pr_body_scan_citation` exists to gate.
    const PROSE_TASK_7A24C653: &str = r#"
- AC1. The derived `tech_design` gate must not be emitted (or must not be `outstanding`) for a task whose comments carry a `[tech-design-not-required]` waiver. Reuse the fact the projection already computes (`hasTechDesignWaiver`); pass it into `mapTask` rather than re-querying comments in `_mapper.ts`.
- AC2. Regression test: a code task with a waiver comment and a `pending` tech_design approval row maps to NO outstanding `tech_design` gate at status `ready`; and a code task WITHOUT a waiver and with a `pending` row STILL maps to the outstanding tech_design gate owned by Quinn. Put the test where CI DISCOVERS it (rev-417 lesson: assert the call site, and check `.github/workflows/ci.yml`'s `python -m unittest discover` list actually includes the directory you add the test to - a green suite over a function that is never called is a signal that cannot fail).
- AC3. Defence in depth in the client: `agent_task_queue.py` must not attribute a wait to a gate owner that the task's own waiver has already satisfied, so a stale server gate cannot mask the real blocker (here: implementer capacity). Assert the CALL SITE, not just the helper.
- AC4. Verify in the LANE'S OWN VERDICT, printing the INSTRUMENT (commands + printed output) in the PR body: `agent_task_queue.py --assignee Rowan --attention-owner Rowan --json` must show `9d2ab5e1`, `5be4d094` and `58e5523b` with reason "delivery is ready for Lobster promotion to doing" and NOT "active workflow handoff is owned by Quinn"; `actionableTaskCount` must be unchanged. Paste the BEFORE output too - the before read is what proves the mechanism.
- AC5. Do not change the gate semantics for tasks that DO have a design: a code task with a `[tech-design] <url>` comment and no granted tech_design approval must still show the outstanding tech_design gate owned by Quinn. Add a test for that.
"#;

    /// The same five criteria rewritten in the canonical checkbox form.
    fn canonical_form(prose: &str) -> String {
        prose
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|line| {
                let rest = line.trim_start_matches("- ");
                let (label, text) = rest.split_once(". ").expect("prose AC line");
                format!("- [ ] {label}: {text}")
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn parse_ac_entries_recognises_prose_form_acs() {
        // Before this fix these five lines parsed as ZERO ACs.
        let entries = parse_ac_entries(PROSE_TASK_7A24C653);
        assert_eq!(entries.len(), 5, "prose AC bullets must parse: {entries:?}");
        let labels: Vec<&str> = entries.iter().map(|(l, _)| l.as_str()).collect();
        assert_eq!(labels, vec!["AC1", "AC2", "AC3", "AC4", "AC5"]);
        assert!(
            entries[3].1.contains("in the PR body"),
            "AC4's text must survive parsing intact: {:?}",
            entries[3].1
        );
    }

    #[test]
    fn canonical_and_prose_forms_produce_identical_entries() {
        let prose = parse_ac_entries(PROSE_TASK_7A24C653);
        let canonical = parse_ac_entries(&canonical_form(PROSE_TASK_7A24C653));
        assert_eq!(prose, canonical);
    }

    #[test]
    fn task_description_acs_recognises_prose_form() {
        let description = format!("**Acceptance Criteria**\n\n{PROSE_TASK_7A24C653}");
        let acs = task_description_acs(&description);
        assert_eq!(acs.len(), 5, "prose ACs must be visible to the gate: {acs:?}");
        assert_eq!(acs[0].0, "AC1");
    }

    #[test]
    fn prose_form_pr_body_acs_are_not_silently_counted_as_delivery() {
        // A prose PR-body line has no checkbox, so it carries no recorded
        // tick and must NOT count as a delivery claim. Failing loudly is
        // the point; a vacuous pass is what this family of bug produced.
        let body = "## Acceptance Criteria\n\n- AC1. prose form, no checkbox\n";
        assert!(
            scoped_ac_entries("7a24c653", extract_ac_section(body)).is_empty(),
            "an unmarked prose AC line must not read as a checked delivery AC"
        );
        // The checkbox-with-dash form DOES carry a tick, so it is a
        // delivery claim (the PR #1311 shape).
        let body = "## Acceptance Criteria\n\n- [x] AC1 - regression test: prose separator\n";
        let entries = scoped_ac_entries("7a24c653", extract_ac_section(body));
        assert_eq!(entries.len(), 1, "dash-separated checked AC must parse");
        assert_eq!(entries[0].0, "AC1");
    }

    #[test]
    fn ac_labels_in_pr_body_recognises_prose_form() {
        let body = "## Acceptance Criteria\n\n- AC1. prose form\n- [x] AC2 - dash form\n";
        let labels = ac_labels_in_pr_body(body);
        assert_eq!(labels, vec!["AC1".to_string(), "AC2".to_string()]);
    }

    #[test]
    fn prose_form_task_acs_raise_the_hidden_secret_scan_pr_body_failure() {
        // The regression Ash proved by canonicalisation on task 7a24c653:
        // with the task description in prose form the gate graded ZERO ACs
        // and returned `failures: []` - a vacuous pass. With the prose
        // form parsed, AC4's PR-body claim now raises the
        // `secret-scan-pr-body` citation failure that was hidden behind it.
        let description = format!("**Acceptance Criteria**\n\n{PROSE_TASK_7A24C653}");
        let task_acs = task_description_acs(&description);
        assert_eq!(task_acs.len(), 5);

        let pr_body = "## Acceptance Criteria\n\n\
            - [x] AC1: the derived gate is not emitted (testID: ci-job)\n\
            - [x] AC2: regression test (testID: ci-job)\n\
            - [x] AC3: client defence in depth (testID: ci-job)\n\
            - [x] AC4: lane verdict prints the instrument (testID: ci-job)\n\
            - [x] AC5: unchanged semantics for tasks with a design (testID: ci-job)\n";

        let failures = mechanical_evidence_failures("7a24c653", &task_acs, pr_body, &[]);
        assert!(
            failures
                .iter()
                .any(|f| f.starts_with("AC4") && f.contains("secret-scan-pr-body")),
            "the hidden AC4 secret-scan-pr-body failure must now surface: {failures:?}"
        );
        assert_eq!(
            failures.len(),
            1,
            "only AC4 makes a PR-body claim, so only it may fail: {failures:?}"
        );
    }
}
