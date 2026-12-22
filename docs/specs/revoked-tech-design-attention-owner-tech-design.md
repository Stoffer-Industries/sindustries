---
status: draft
task_id: 3870f532-c49e-4e67-94eb-c946e790696f
product_spec: n/a (internal tooling — feature-task lobster routing defect)
shipped_pr: null
shipped_date: null
---

# A revoked `tech_design` approval must not keep Quinn at the attention head of a `ready` task — Tech Design

## Links

- Task: `3870f532-c49e-4e67-94eb-c946e790696f` (code, `open`, priority **high**, assignee Rowan, tags `lobster`/`tasks-api`/`attention-owner`/`feature-task`)
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-3870f532-revoked-tech-design-attention` (from `origin/main` @ `d7e69729`)
- Worktree: `/Volumes/WD1/worktrees/rowan/task-3870f532-revoked-tech-design-attention`
- Live instance measured for this design: task `0d017d05-31ba-4409-b7a7-d1b09633ec9d` (`ready`, assignee Rowan, `blocked: true`)
- Primary code surface: `agents/workflows/feature-task/src/spec_check_ready.rs` (the feature-task lobster)
- Supporting surfaces: `agents/workflows/feature-task/src/product_spec_parsing.rs`, `.../task_approvals.rs`, `.../api_client.rs`, `.../main.rs` (the `TaskApproval` row shape), `services/tasks-api/src/routes/taskAttentionOwners.ts` (the reconcile endpoint), `services/tasks-api/src/routes/tasks/_validation.ts` (owner normalisation)
- No product spec: this is internal workflow tooling with no user-facing surface. The task description is the spec.

## Problem (measured live, not carried)

A `tech_design` approval row can be **revoked**. When it is, there is nothing left for the reviewer to approve — a **fresh design is owed by the implementer**. The feature-task lobster does not model that state, so a revoked row is indistinguishable from a `pending` row and the task is routed to Quinn forever.

Live instance, task `0d017d05-31ba-4409-b7a7-d1b09633ec9d`, read 2026-12-22T18:2xZ from the cloud Tasks API:

| Field | Value |
| --- | --- |
| `status` | `ready` |
| `assignee` | `Rowan` |
| `blocked` | `true` |
| `attentionOwners` | `["Quinn"]` |
| `attentionOwnerDetails` | one row — `owner: Quinn`, `position: 0`, `addedBy: Quinn`, `note: "Tech design approval is required before delivery can proceed."`, `createdAt: 2026-12-20T01:19:05.100Z` |
| `workflowGates` | `[{ roleId: "tech_design_gate", owner: "Quinn", gate: "tech_design", state: "outstanding" }]` |
| `tech_design` approval | owner Quinn, `state: "revoked"`, `approvedAt 2026-12-13T00:19:31.953Z`, `revokedAt 2026-12-15T17:19:21.793Z` (the note records Quinn's approval reasons, plus the decision to revoke) |
| comments | 45 |

The oscillation is visible in that task's own comment history:

- `2026-12-19T19:51:25Z` — Quinn: *"Attention owner 'Rowan' added at position 0 by Quinn: Quinn's tech-design review is complete: NOT APPROVED …"* (Quinn advances the head to the implementer)
- `2026-12-19T20:53:40Z` — lobster: *"Attention owner 'Quinn' added at position 0 by Quinn: Tech design approval is required before delivery can proceed."* (the next sweep restores Quinn)
- `2026-12-19T21:20:13Z` — Quinn advances to Rowan again
- `2026-12-19T23:19:18Z` — the sweep restores Quinn
- `2026-12-19T23:58:07Z` — Quinn advances to Rowan a third time
- `2026-12-20T01:19:05Z` — the sweep restores Quinn **again**

So the gate head flips between Quinn and the implementer on every sweep, and the persisted Quinn row is regenerated with a **fresh `createdAt`** each time the implementer (or Quinn) clears it. The task is `ready` + `blocked` and cannot progress: Quinn cannot approve a revoked row, and the implementer is told (by the note) that Quinn must approve.

## Root cause (read at `d7e69729`, not assumed)

1. **The row state is collapsed to a boolean before the resolver sees it.**
   `agents/workflows/feature-task/src/product_spec_parsing.rs:439`

   ```rust
   pub(crate) fn tech_design_approved_structured(task: &Task) -> bool {
       task_approvals::task_approval_granted(task, "tech_design")
   }
   ```

   and `agents/workflows/feature-task/src/task_approvals.rs:56`

   ```rust
   pub(crate) fn task_approval_granted(task: &Task, approval_type: &str) -> bool {
       task.approvals.iter().any(|a| a.approval_type == approval_type && a.state == "approved")
   }
   ```

   The structured row already carries the state — `TaskApproval.state: String` (`agents/workflows/feature-task/src/main.rs:317`, the field at `:323`) — but the lobster only ever asks "approved?" . `revoked` and `pending` are the same value to it.

2. **The resolver therefore sends every un-approved `ready` task to Quinn.**
   `agents/workflows/feature-task/src/spec_check_ready.rs:452` (`workflow_attention_owner`), the `ready` arm at `:454-459`:

   ```rust
   "ready"
       if !product_spec_parsing::tech_design_approved_structured(task)
           && !product_spec_parsing::tech_design_waived(task) =>
   {
       Some("Quinn".to_string())
   }
   ```

   `revoked` fails `tech_design_approved_structured` exactly like `pending` fails it, so both land on `Some("Quinn")`.

3. **The persisted reason is the "Quinn must approve" note.**
   `agents/workflows/feature-task/src/spec_check_ready.rs:800` (`workflow_attention_reason`), the `quinn`/`ready` arm at `:801-803`:

   ```rust
   "quinn" if task.status == "ready" => {
       "Tech design approval is required before delivery can proceed.".to_string()
   }
   ```

   On a revoked row that statement is false: Quinn has already reviewed and revoked; what is required is a **fresh design from the implementer**.

4. **The reconciler replaces the head in place, which is how the duplicate row arises.**
   `agents/workflows/feature-task/src/spec_check_ready.rs:704` (`reconciled_attention_owners`) writes `owners[0] = desired.to_string()` (`:725`) when the current head is a managed owner. If the stack is `["Quinn", "Rowan"]` and the desired head becomes `Rowan`, that write produces `["Rowan", "Rowan"]`.

   The cloud API already collapses that (`normalizeAttentionOwners`, `services/tasks-api/src/routes/tasks/_validation.ts:105`, dedupe at `:116-119`), and the reconcile endpoint matches existing rows **by owner** (`services/tasks-api/src/routes/taskAttentionOwners.ts:195` `rowsByOwner`, `:202` `desiredRows`, `:208` `removedRows`), so a retained owner keeps its row id and its `createdAt` — a retained owner is never duplicated. But the lobster should not rely on the API to collapse a list it built wrongly: the duplicate is created in Rust and only tolerated downstream.

## Scope

**In scope (the four task ACs):**

- Expose the structured approval **state** (not only approved/not-approved) to the attention resolver.
- Resolve the attention head of a `ready` task whose `tech_design` approval is **revoked** to the **delivery owner** (the assignee) instead of Quinn, with a persisted note that names the fresh design the implementer owes.
- Never persist a duplicate managed row for the same owner.
- Regression tests for all three.

**Out of scope (adjacent surfaces, see "Adjacent surface" below):**

- The `ready_checks` failure text and `workflow_handoff` that still name Quinn for a revoked row.
- The `tech_design` **gate** row (`roleId: tech_design_gate`, `owner: Quinn`) that the same stage keeps outstanding.
- Any change to the Tasks API's reconcile endpoint contract.
- Any change to `61a4a22b` (the delivery-evidence DB task) or to the incident-queue work.

## Ownership boundary check — where is the source of truth?

The natural source of truth for "is the design still approved?" is the **structured `TaskApproval` row owned by the Tasks API** — an API-owned contract, not UI-local state, not a workflow-owned cache. The lobster is a **reader** of that row.

That means the durable fix is to read the row's `state`, not to add a second, workflow-owned notion of "revoked". There is no new field, no new column, no new marker comment and no new local state file:

- **No API change.** `TaskApproval.state` already exists (`main.rs:317`) and already carries `revoked` — the row on the live instance proves it.
- **No duplicate metadata.** Nothing is persisted to the task by the fix beyond the attention-owner row the reconciler already writes.
- **One source of truth.** `product_spec_parsing` becomes the single place that knows how to read the tech-design approval row, so `spec_check_ready.rs` does not grow a second, divergent notion of approval state.

This is the durable boundary, not a shim: the alternative (a `[tech-design-revoked]` comment marker, or a workflow-local flag) would create exactly the second source of truth the codebase already had to clean up once (task `7db08a30`, SQL/JS rule drift).

## Design decisions

**D1 — Read the row state, do not infer it.** Add a state accessor next to the existing boolean so the two cannot drift:

- `agents/workflows/feature-task/src/task_approvals.rs` — `pub(crate) fn task_approval_state(task: &Task, approval_type: &str) -> Option<&str>`: the state of the **first** row matching the type (mirrors `task_approval_granted`'s "any row of this type" semantics, but returns the state instead of a bool).
- `agents/workflows/feature-task/src/product_spec_parsing.rs` — `pub(crate) fn tech_design_approval_state(task: &Task) -> Option<&str>` and `pub(crate) fn tech_design_approval_revoked(task: &Task) -> bool` (`state == "revoked"`).

  `product_spec_parsing` exposes the state, so AC1's "`product_spec_parsing` must expose the row state" holds literally, and `spec_check_ready.rs` gains a `revoked` branch whose identifier carries the word (AC1's `git grep -n "revoked" agents/workflows/feature-task/src/spec_check_ready.rs` check).

**D2 — A revoked approval resolves to the delivery owner, not to `None` and not to Quinn.** In `workflow_attention_owner`'s `ready` arm:

```rust
"ready"
    if !product_spec_parsing::tech_design_approved_structured(task)
        && !product_spec_parsing::tech_design_waived(task) =>
{
    if product_spec_parsing::tech_design_approval_revoked(task) {
        // A revoked approval is a design the reviewer cannot grant: the
        // implementer owes a FRESH design. Resolve to the delivery owner.
        task.assignee.clone()
    } else {
        Some("Quinn".to_string())
    }
}
```

Why the assignee rather than `None`:

- `None` would **not** clear the stale Quinn row. The removal branch of `reconciled_attention_owners` (`:734-748`) removes the head only when one of three positive predicates holds: `managed_owner_reason_satisfied`, `automated_delivery_checklist_slot`, or *managed owner && `ash_qa_gate_open_without_escalation`*. For a `ready` task with a revoked row none holds: `managed_owner_reason_satisfied`'s Quinn arm (`:651-657`) is true only when the tech design is **approved** or waived; `automated_delivery_checklist_slot` (`:757`) requires the owner to be the assignee; and `ash_qa_gate_open_without_escalation` (`:443`) requires implementer PR URLs, which a `ready` task does not have. So `None` would leave Quinn's row in place — the head would stay wrong.
- The assignee **is** the right owner: the task is `ready` and `blocked`, the design is owed by the implementer, and the assignee queue already surfaces the task (`agent_task_queue.py`'s assignee filter). Writing the explicit row additionally gives the sweep a place to persist *why* (the note below), which is what makes the state legible to Quinn, Tom and the next agent.
- If the task has no assignee, `task.assignee.clone()` is `None`, which degrades to the queue-only behaviour — the safe fallback.

**D3 — The persisted note names the fresh design.** `workflow_attention_reason` (`:800`) currently has a single `"rowan"` arm whose note is about *delivery evidence* (`:810-821`, written for task `dbce028f`). A revoked tech design is a different reason, so the note must be state-aware — otherwise the workflow would persist a false statement ("the delivery owner must address the outstanding workflow evidence") about a task whose problem is a missing design.

A state-aware guard runs before the match:

```rust
pub(crate) fn workflow_attention_reason(task: &Task, owner: &str) -> String {
    if task.status == "ready"
        && product_spec_parsing::tech_design_approval_revoked(task)
        && owner.eq_ignore_ascii_case(task.assignee.as_deref().unwrap_or_default())
    {
        return "The tech design approval was revoked; the implementer owes a fresh tech design before delivery can proceed.".to_string();
    }
    match owner.to_ascii_lowercase().as_str() { /* unchanged */ }
}
```

The guard is narrow on purpose: it only fires for a `ready` task whose tech-design approval is revoked and only for the delivery owner. The existing `"rowan"` evidence note and the `"quinn"`/`ready` note are untouched, so the `automated_delivery_checklist_slot` comparison (`:764`) keeps working for every other case.

**D4 — No duplicate managed row, in the lobster rather than by API tolerance.** `reconciled_attention_owners` gets an explicit de-duplication of the owner vector (case-insensitive, first occurrence wins) applied to the vector it returns, so the list it hands to the API can never contain the same owner twice. This is belt-and-braces over `normalizeAttentionOwners`' collapse, and it makes the invariant testable in Rust (AC4).

**D5 — A retained row is never rewritten, and a retained managed row is never duplicated.** The reconcile endpoint already preserves the row (and its `createdAt`) for an owner that remains in the stack (`taskAttentionOwners.ts:195-208`), and only repairs `note`/`addedBy` when one of them is missing (`:231`). So:

- If the head already **is** the delivery owner, the sweep must not write again: `reconcile_workflow_attention` (`:955`) returns early when `desired == task.attention_owners` and the metadata is complete (`:957-960`). The existing `attention_owner_metadata_complete` check (`:824`) already guarantees the row has a non-empty `addedBy` and note, so no new row, no new `createdAt`.
- If the head is Quinn (the live instance) and the desired head is the delivery owner, the reconciler replaces it: the endpoint deletes the Quinn row (`:221`) and creates the delivery-owner row with the new note. That is a genuine state change, so a new row and a new audit comment are correct — the comment is exactly how the oscillation above became visible.

**D6 — A reason-bearing row written by a human is left alone.** The endpoint deliberately does not overwrite an existing note (`:231` repairs only missing metadata). So if Quinn has already advanced the head to Rowan with her own reason ("NOT APPROVED — …"), the sweep will not overwrite that note. That is intended: a human's reason-bearing row is evidence, not a workflow artefact.

**D7 — No `doing`-task policy interaction.** The reconcile endpoint's policy checks (`attentionOwnerPolicyFailure`, `taskAttentionOwners.ts:107-140`, including `TOM_NOT_ACTIONABLE` and `DORMANT_QUINN_SLOT`) only apply to `doing` tasks. This task is `ready`, so the new head cannot trip them.

## Implementation plan (one PR, two slices)

### Slice 1 — the four ACs (this PR's core)

| # | File | Change |
| --- | --- | --- |
| 1 | `agents/workflows/feature-task/src/task_approvals.rs` | add `task_approval_state(task, approval_type) -> Option<&str>` next to `task_approval_granted` (`:56`) |
| 2 | `agents/workflows/feature-task/src/product_spec_parsing.rs` | add `tech_design_approval_state` + `tech_design_approval_revoked` next to `tech_design_approved_structured` (`:439`) / `tech_design_waived` (`:447`) |
| 3 | `agents/workflows/feature-task/src/spec_check_ready.rs` | `workflow_attention_owner` `ready` arm (`:454-459`): revoked → `task.assignee.clone()`, otherwise Quinn (D2) |
| 4 | `agents/workflows/feature-task/src/spec_check_ready.rs` | `workflow_attention_reason` (`:800`): state-aware fresh-design note (D3) |
| 5 | `agents/workflows/feature-task/src/spec_check_ready.rs` | `reconciled_attention_owners` (`:704`): de-duplicate the returned owner vector (D4) |
| 6 | `agents/workflows/feature-task/src/spec_check_ready.rs` | tests in the existing `mod tests` (`:1117`), reusing `approval_row` (`:1278`) and `routing_task` (`:1286`) |
| 7 | `docs/systems/tasks.md` | one short paragraph: the `ready` attention head for a revoked tech-design approval is the delivery owner, not Quinn |

No new module, no new dependency, no API change, no database change, no `.openclaw` change.

### Slice 2 — optional, pending Quinn's answer on Q1 below

The `ready_checks` stage (`spec_check_ready.rs:191`, the tech-design failure at `:222` and the `workflow_handoff("tech_design_approver", "tech_design", …)` at `:246-251`) still fails a revoked row with *"Structured `tech_design` approval is missing or not approved."* and hands the gate to Quinn. **That is the same defect on a different surface** and it keeps a `tech_design_gate` outstanding against Quinn (visible on the live instance). It is out of scope for AC1–AC4 and would need its own ACs, so it is listed as a follow-up task rather than smuggled into this PR. Quinn's answer on Q1 decides whether it is a second slice of this PR or a separate task.

## Data model / API contract changes

**None.** The fix reads the existing `TaskApproval.state` field and writes only through the existing reconcile endpoint, whose contract is unchanged:

- `POST /tasks/:id/attention-owners/reconcile` (`services/tasks-api/src/routes/taskAttentionOwners.ts:155`) — body `{ attentionOwners: string[], note: string }`.
- Rows are matched by owner and retained with their id (`taskAttentionOwners.ts:195-208`); removed owners' rows are deleted (`:221`); `note`/`addedBy` are repaired only when missing (`:231`).
- `normalizeAttentionOwners` (`services/tasks-api/src/routes/tasks/_validation.ts:105`) de-duplicates and caps the stack.

## Workflow, cron, and skill changes

**None.** No new cron, no new skill, no new workflow step. The fix is inside the existing feature-task lobster's `ready` stage, which already runs on the Task Lobsters sweep.

## `.openclaw` boundary notes

None. The change is entirely inside `agents/workflows/feature-task/` (Rust) plus one doc paragraph in `docs/systems/tasks.md`. It does not touch `.openclaw/`, agent definitions, heartbeat procedures, skills or crons. It does **not** require the Tasks API to be redeployed: the lobster binary is the only changed artifact.

## Test plan

**Commands (CI parity):**

- `cargo test --manifest-path agents/workflows/feature-task/Cargo.toml` (CI: `.github/workflows/ci.yml:526`)
- `cargo clippy --manifest-path agents/workflows/feature-task/Cargo.toml --all-targets -- -D warnings` (CI: `.github/workflows/ci.yml:1942`)
- `python -m unittest discover -s agents/workflows/feature-task -p 'test_*.py'` (CI: `.github/workflows/ci.yml:139`)
- `python -m unittest discover -s agents/lib -p 'test_*.py'` — the shared Python surface this change does **not** touch, kept green as a regression guard (CI: `.github/workflows/ci.yml:133`).

**AC-by-AC verification matrix** (this matrix lives in this doc only — it must not be copied into a PR body):

| AC | Verification | Layer | Test |
| --- | --- | --- | --- |
| AC1 — the resolver sees the row **state** | `git grep -n "revoked" agents/workflows/feature-task/src/spec_check_ready.rs` shows the resolver branch; `product_spec_parsing` exposes `tech_design_approval_state` | unit (Rust) | `tech_design_approval_state_reports_the_row_state` (approved / pending / revoked) |
| AC2 — a revoked `ready` task resolves to the delivery owner, never Quinn, with a fresh-design note | resolver + reason unit tests | unit (Rust) | `revoked_tech_design_resolves_to_the_delivery_owner_not_quinn`; `revoked_tech_design_note_names_the_fresh_design`; `pending_tech_design_still_resolves_to_quinn` |
| AC3 — regression test | resolver unit test | unit (Rust) | `revoked_tech_design_never_yields_quinn_and_pending_still_does` (both halves in one test, so the preserved behaviour is asserted alongside the fix) |
| AC4 — no duplicate managed row | reconciler unit test | unit (Rust) | `reconciled_attention_owners_does_not_duplicate_the_delivery_owner` (stack `["Quinn","Rowan"]` → `["Rowan"]`; stack `["Rowan"]` → `["Rowan"]`, unchanged) |

**No E2E coverage is planned, and the reason is recorded here before implementation starts:** this is a Rust workflow binary with no user-facing surface. The end-to-end behaviour is "the lobster sweep does not put Quinn at the head of a `ready` task with a revoked tech design", which is exercised by the lobster's own unit tests plus one live read-back of the target task after deploy. There is no app screen and no app flow to drive, so no `test/e2e/` file is planned; the fallback layer is the Rust unit test (integration layer).

**Live verification after merge** (not a substitute for the unit tests): re-read task `0d017d05` from the cloud Tasks API and confirm the head is no longer a Quinn row with the note *"Tech design approval is required before delivery can proceed."*, and that no second row was created for the same owner.

## Adjacent surface (out of scope, needs its own task)

The `ready_checks` stage of the same lobster still treats a revoked row as "Quinn must approve":

- `agents/workflows/feature-task/src/spec_check_ready.rs:222` — failure text *"Structured `tech_design` approval is missing or not approved."*
- `agents/workflows/feature-task/src/spec_check_ready.rs:246-251` — `workflow_handoff("tech_design_approver", "tech_design", "Tech design approval is required")`, which is what creates the `tech_design_gate` outstanding against Quinn on the live instance.

Until that is addressed, the **attention head** is fixed by this task but the **tech-design gate** still points at Quinn, so Quinn's gate queue can still show the task. A follow-up task should state, as its own ACs, that (a) a revoked tech-design row must not produce a "Quinn must approve" failure text or a `tech_design_approver` handoff, and (b) the outstanding `tech_design` gate for that state must be owned by the delivery owner or be absent.

## Open questions (for Quinn; none block slice 1)

1. **Should the `tech_design` GATE also move to the delivery owner for a revoked row (slice 2), or stay a separate task?** The attention head and the gate are the same defect on two surfaces; fixing only the head leaves Quinn's gate queue showing the task. I recommend slice 2 in this PR because the two surfaces are read from the same row and the change is ~10 lines — but it needs its own ACs, so it is Quinn's call.
2. **Does a revoked approval need a distinguishable "must re-submit" signal on the task (a comment marker), or is the approval row's `revoked` state sufficient?** This design says the row is sufficient — a second marker would create a second source of truth.
3. **Should the fresh-design note be worded by the workflow or supplied by the implementer?** The workflow owns the note it persists, so the wording is fixed in `workflow_attention_reason`; if Tom/Quinn want a different phrase, it is a one-line change before merge.
4. **Should a revoked `tech_design` row on a `doing` task also re-route?** Today only the `ready` arm reaches the tech-design gate, so a revoked row on a `doing` task is not routed to Quinn by this arm at all — out of scope, but worth confirming that is intended.

## Risks

| Risk | Likelihood | Mitigation |
| --- | --- | --- |
| The delivery-owner row replaces Quinn's row on a live task, and the audit comment reads as "the lobster handed this to Rowan" | certain (that is the fix) | The note names the revoked approval and the fresh design owed, so the reason is legible without opening the approval row |
| Quinn had *deliberately* left herself at the head of a revoked-row task for a reason unrelated to the tech design | low | Quinn's manual rows carry her own reason-bearing notes, which the reconcile endpoint does not overwrite (D6); only the lobster's own managed head is replaced |
| The de-duplication (D4) changes behaviour for other stacks that legitimately carried a duplicate owner | low | The API already collapses duplicates (`_validation.ts:116-119`), so no persisted stack changes; the Rust change only makes the input well-formed |
| Slice 2 (the gate) stays out and Quinn's queue keeps showing revoked-row tasks | medium | Recorded as an explicit adjacent surface + follow-up task; Q1 asks Quinn to decide |

## References

- Task: `3870f532-c49e-4e67-94eb-c946e790696f` (AC1-AC4 as quoted in the task description).
- Live instance: `0d017d05-31ba-4409-b7a7-d1b09633ec9d` (read 2026-12-22T18:2xZ).
- Related history: task `7db08a30` (one source of truth for the marker vocabulary / SQL-vs-JS rule drift — the same "second source of truth" hazard this design avoids), task `5cb4a8fe` (a `doing`-task Quinn row stripped by a permanent historical fact — the reason `managed_owner_reason_satisfied` is state-scoped), task `dbce028f` (the delivery-evidence note on the `"rowan"` arm), task `fb9a7a3e` (the gate-owner fallback that makes an explicit row unnecessary in the ordinary case).
