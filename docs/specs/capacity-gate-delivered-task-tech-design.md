# Tech design — the implementer-doing-capacity gate must not block a task whose delivery already landed

**Task:** `e3a3f373-515a-490b-b5c1-76b3e015aead` — "💻 Capacity gate blocks a task whose implementation work is already delivered"
**Repo:** `Stoffer-Industries/sindustries`
**Branch:** `task-e3a3f373-capacity-gate-delivered-task`
**Worktree:** `/Volumes/WD1/worktrees/rowan/e3a3f373-capacity-gate`
**Base:** `origin/main` @ `68e4905f` ("fix(tasks): honor tech-design waivers in derived gates")
**Product spec:** not applicable — this is a `taskType: code` task; the `**Spec:**` line is optional for code tasks and the fix has no user-visible/app-flow surface.

---

## 1. Problem statement

Task `0d017d05` ("Capacity gate over-counts an implementer's doing tasks") had its fix **already merged and delivered** — PR #1303 merged 2026-12-23T02:02:19Z, and the task carries the delivery marker `[implementer-prs] .../pull/1303` written 2026-12-23T01:04:29Z. Its `tech_design` approval is `approved`. It is still sitting in `status: ready` with a stale `failureFingerprint`:

```
Implementer `Rowan` already has 2 active task(s) in `doing` (limit 2).
```

Its `qa_agent` gate row is suppressed, so the QA lane reads as dark. The task cannot close, and the task that *fixes* the capacity gate is blocked by the capacity gate.

The mechanism is a **deadlock, not a stale build**:

1. The code-task pipeline is
   `load_task -> code_task_tech_design_check -> code_task_ready_checks -> code_task_verify_delivery -> feedback_aggregate -> post_merge`,
   and every stage after `code_task_ready_checks` is gated on that stage's `criteriaMet` via `agents/workflows/run_if_criteria_met.py`.
2. `code_task_ready_checks` evaluates the implementer-doing-capacity gate **before** any transition. `is_past(task, "ready")` is a strict `>` comparison over `STATUS_ORDER` (`agents/workflows/feature-task/src/lobster_state.rs:325`), so a task already in `ready` is **not** "past ready" and does reach the capacity gate.
3. `code-task-verify-delivery` — the stage that would confirm the already-merged PR and close the task — therefore **never runs** while the capacity gate fails.
4. The capacity gate is a gate about **starting** implementation work. On a task whose implementation work has already landed, it is evaluating a question that no longer applies — and it evaluates it against the implementer's *current* load, which the code-task lobster keeps filling.
5. `delivery_evidence_blocks_qa` (`services/tasks-api/prisma/migrations/20261222090000_delivery_evidence_gate_function/migration.sql:41-110`) reads the latest `[lobster-state]` comment's `failureFingerprint`, sees the stale capacity string, and suppresses the `qa_agent` gate row. The fingerprint is only cleared by a **successful** lobster pass — which needs the capacity gate to pass.

**The circularity:** the task that fixes the capacity gate is blocked by the capacity gate, on a task whose work is already delivered, waiting for a capacity slot that only frees when the implementer finishes other work.

---

## 2. Measured facts (do not re-derive)

- The **corrected** counted-set rule IS live: `implementer_doing_capacity_count` filters `&& !is_delivered(task)` (`src/lobster_state.rs:215-254`), landed in `9f2a9fdf` (PR #1303, merged 02:02:19Z), lobster binary rebuilt at 02:03:26Z. Running the crate's own `ready-checks` stage against production at 05:0xZ reports count **2**; under the retired rule it would be **5**. Nothing needs rebuilding or deploying for that part.
- Count history: **2** at 02:54:25Z (`0626a7b6` + `79b67168`) -> **1** at 03:07:16Z (`79b67168` delivered, PR #1304) -> **0** at 04:04:39Z (`0626a7b6` delivered, PR #1306) -> **2** again at 04:53Z as new work started.
- `0d017d05`: status `ready`; `statusChangedAt` 2026-12-13T00:52:33Z; latest `[lobster-state]` comment 2026-12-23T02:54:25.863Z. The 04:53Z sweep re-evaluated it and the fingerprint string was IDENTICAL, so no new state comment was written — which is why the 02:54Z comment looks current.
- The gate is consulted on the **READ** path only (`services/tasks-api/src/routes/tasks/_mapper.ts:161`, `_deliveryEvidence.ts:20`). The approval WRITE path (`services/tasks-api/src/routes/taskApprovals.ts:85+`) does not consult it.

---

## 3. Root cause in code

| # | Location | Current behaviour |
|---|---|---|
| R1 | `agents/workflows/feature-task/src/spec_check_ready.rs:364-410` (`code_task_ready_checks`) | Evaluates `implementer_doing_capacity_failures` unconditionally, then calls `transition_or_block(..., "doing", "code_task_ready_checks", failures, ...)`. There is no notion of "this task's implementation already landed". |
| R2 | `agents/workflows/feature-task/src/lobster_state.rs:259-272` (`implementer_doing_capacity_failures`) | Emits the capacity failure string whenever the count >= limit, regardless of whether the *current* task still needs implementation work. |
| R3 | `agents/workflows/feature-task/src/lobster_state.rs:325` (`is_past`) | Strict `>` over `STATUS_ORDER`: a task already in `ready` is not "past ready", so the early-return path does not fire for `0d017d05`. |
| R4 | `agents/workflows/feature-task/src/spec_check_ready.rs:1076+` (`transition_or_block`) | Clears `failure_fingerprint` **only** when `failures.is_empty()` **and** a transition actually happens. The `is_past` early-return path returns `Ok(env)` before reaching it, leaving any prior fingerprint in place. |
| R5 | `agents/workflows/feature-task/code-task.lobster.yaml:53-66` | `code_task_verify_delivery` is gated by `run_if_criteria_met.py` on the previous stage's `criteriaMet` — so a blocked `code_task_ready_checks` strands every later stage. |

---

## 4. Design decisions

**D1 — The capacity gate is a *start-work* gate, so it must not apply to a task whose work already landed.**
The gate's purpose is to stop an implementer from starting a third concurrent implementation. If the current task's implementation has already been delivered (delivery marker naming a PR), no new implementation work is being started, and the gate's question is moot. Fix: in `code_task_ready_checks`, evaluate the capacity gate **only when the current task is not already delivered**.

**D2 — "Already delivered" is decided by the crate's existing marker rule, not by a new GitHub call.**
The crate already has `is_delivered(task)` (`src/lobster_state.rs:159-169`): a comment line that starts with a delivery marker (`[implementer-prs]`, `[rowan-prs]`, …) **and** names a PR URL. It is deliberately stricter than the server-side rule (the crate's counted set is a subset of the server's delivered set — it can only ever count *more* tasks against the limit, never fewer). Reusing it means **one source of truth** for "delivered" and no new dependency.

**D3 — Merged-ness stays with the stage that already owns it.**
AC1 says "a delivery marker naming a MERGED PR". The lobster crate has no GitHub API client and no PR-state lookup in the capacity path, and adding one would put a network dependency into a gate that runs on every agent sweep. Instead: the capacity gate answers "is new implementation work starting?" (marker present -> no), and `code-task-verify-delivery` — the stage that already verifies the merged PR — answers "did the delivery actually land?". If the marker names an unmerged PR, verify-delivery blocks the task with an accurate fingerprint, which is a *correct* block (the work is not delivered). This split keeps the fix inside the crate, keeps `verify-delivery` the single authority on merged-ness, and avoids a second source of truth for PR state.
> **Open question for Quinn (Q1, see §9):** confirm the marker-vs-merged split, or require the gate itself to verify merge state via GitHub (adds a network dependency + a second PR-state source of truth).

**D4 — A stale `failureFingerprint` must be retired even when the stage concludes "no transition needed".**
`transition_or_block` already clears the fingerprint on a successful transition. The gap is the `is_past` early-return path (`R4`), which returns before touching it. Fix: that path clears `failure_fingerprint` and writes the `[lobster-state]` comment with a null fingerprint, so `delivery_evidence_blocks_qa` stops suppressing the `qa_agent` row.

**D5 — No state-machine change.**
`ready -> doing -> acceptance -> done` stays as it is. A delivered task still walks `ready -> doing` (the pipeline's shape requires it); it does not consume a capacity slot because `implementer_doing_capacity_count` already excludes delivered tasks. The transition is what hands the task to `code-task_verify_delivery`.

---

## 5. Implementation plan (milestones)

Each milestone is independently testable, reversible and mergeable.

**M1 — Skip the capacity gate for a delivered current task (AC1, AC2).**
In `agents/workflows/feature-task/src/spec_check_ready.rs`, `code_task_ready_checks`:
- after the implementer-required gate, read the current task's delivery state with `lobster_state::is_delivered(&env.task)`;
- when it is `true`, do **not** extend `failures` with `implementer_doing_capacity_failures(...)` (the implementer gate itself stays);
- otherwise behave exactly as today.
The counted set for *other* tasks is untouched: `implementer_doing_capacity_count` and its `!is_delivered` filter are not modified by this milestone.

**M2 — Retire a stale fingerprint when the stage concludes "no transition needed" (AC3).**
In the `is_past(&env.task, "ready")` early-return branch of `code_task_ready_checks`, clear `env.lobster_state.failure_fingerprint` (and `openclaw_needed`/`openclaw_done` as `transition_or_block` does) and write the state comment via `lobster_state::write_state` so the latest `[lobster-state]` carries a null fingerprint. The comment must be written even when nothing else changed, otherwise the suppression persists.

**M3 — Tests (AC4, AC5).**
- Unit tests in `src/lobster_state.rs` / `src/spec_check_ready.rs`:
  - **AC4 (regression guard):** two undelivered `doing` tasks + a third undelivered task at `ready` -> the capacity failure string is still produced, byte-identical to today's format (`Implementer \`{implementer}\` already has {n} active task(s) in \`doing\` (limit 2).`).
  - **AC5 (delivered case):** a task at `ready` whose comments carry `[implementer-prs] https://github.com/.../pull/1303` -> `code_task_ready_checks` produces **no** capacity failure and reports `criteria_met = true`.
  - **AC3 (fingerprint retirement):** a task with a prior `[lobster-state]` carrying a `failureFingerprint` that reaches the "no transition needed" path -> the written state has `failureFingerprint = None`.
- Integration/contract test in `src/tests_integration.rs`: the delivered-task case **end to end** — task in `ready` with a delivery marker for a merged PR is not blocked by the capacity gate, and the verify-delivery stage runs (`code_task_ready_checks` -> `code_task_verify_delivery`).

**M4 — Docs.**
`docs/systems/tasks.md` (the task-system reference WORKFLOW.md points to) gets the rule that the capacity gate is a start-work gate and does not apply to an already-delivered task, and the note that a null `failureFingerprint` in the latest `[lobster-state]` un-suppresses the `qa_agent` row. Same PR as the code.

---

## 6. Acceptance-criteria -> verification matrix

| AC | How it is satisfied | Planned verification (`testID`) |
|---|---|---|
| AC1 | M1: capacity gate is not evaluated for a delivered current task | `testID: feature-task crate unit tests > code_task_ready_checks::delivered_task_is_not_blocked_by_capacity_gate` |
| AC2 | M1 + D5: the task advances `ready -> doing`, so `code_task_verify_delivery` is reachable | `testID: feature-task crate integration tests > tests_integration.rs::delivered_task_reaches_verify_delivery_stage` |
| AC3 | M2: the "no transition needed" path clears the fingerprint and writes the state comment | `testID: feature-task crate unit tests > code_task_ready_checks::stale_fingerprint_is_retired_when_no_transition_is_needed` |
| AC4 | M3 regression guard: undelivered `doing` tasks still consume slots, a third concurrent task is still refused | `testID: feature-task crate unit tests > lobster_state::tests::undelivered_task_still_consumes_capacity_slot` |
| AC5 | M3 contract test: delivered task at `ready` is not blocked and verify-delivery runs | `testID: feature-task crate integration tests > tests_integration.rs::delivered_task_contract_test` |

E2E note: there is **no** user-visible/app-flow surface on this task (it is a workflow-crate change), so no Playwright E2E is planned. The lower-level fallback is the crate integration test above, which exercises the same stage sequence the production lobster runs.

---

## 7. Test plan and quality gates

Local, from the repository root, before requesting review:

```bash
cargo test --manifest-path agents/workflows/feature-task/Cargo.toml
cargo clippy --manifest-path agents/workflows/feature-task/Cargo.toml --all-targets -- -D warnings
```

Both must exit zero locally; CI enforces the same two gates on PRs that touch `agents/workflows/feature-task/**` (`feature-task-workflow-tests`, `feature-task clippy`).

---

## 8. Service boundary, data ownership, `.openclaw` changes

- **Service ownership:** `agents/workflows/feature-task` (the lobster crate) owns the gate logic; `services/tasks-api` owns task state, comments and the derived `qa_agent` gate row. This change does **not** add an API route, a database table/model, a queue, a cron or a worker, and it does not change the Tasks API contract: the Tasks API keeps deriving the `qa_agent` row from the latest `[lobster-state]` fingerprint exactly as it does today (migration `20261222090000`). The change only makes the crate write the fingerprint it should have written.
- **Data ownership:** no new data. The fix changes *when* the crate writes the existing `[lobster-state]` comment and *which* failures it raises.
- **`.openclaw` changes needed:** none. `~/.openclaw/` is out of Rowan's lane; nothing in the task requires it.

---

## 9. Open questions (for Quinn)

- **Q1 — marker-vs-merged split (D3).** Is it acceptable that the capacity gate treats "delivery marker naming a PR" as delivered and leaves the merged-PR check to `code-task-verify-delivery`? The alternative is to have the gate itself query GitHub for the PR's state, which adds a network dependency to a gate that runs on every sweep and creates a second source of truth for PR state. **Recommendation: the split.**
- **Q2 — fingerprint write on a no-op sweep.** M2 makes the "no transition needed" path write a `[lobster-state]` comment on every sweep where the fingerprint was stale. That is one extra comment per affected task per sweep, and it is a write on a path that was previously read-only. Acceptable? **Recommendation: yes, but only write when the fingerprint actually changes** (i.e. only when there was a stale fingerprint to retire), so the steady state stays silent.

---

## 10. Risks, tradeoffs, rollback

- **Risk:** a task with a delivery marker for an **unmerged** PR now passes the capacity gate and reaches verify-delivery, which will block it with an accurate fingerprint instead of the capacity string. That is the intended re-pointing of the block (the previous block was the wrong one), and it is covered by D3/Q1.
- **Risk:** M2 adds a state write on a previously read-only path (see Q2). Mitigation: write only when retiring a stale fingerprint.
- **Tradeoff:** the gate stops being a blunt "no implementation may start" check for delivered tasks. The regression guard (AC4) keeps the behaviour for genuinely undelivered work.
- **Rollback:** the change is confined to two Rust files in the lobster crate plus one docs file. `agents/workflows/feature-task/**` is outside the CI platform deploy filter and the crate is built on demand from the canonical checkout, so **nothing in production needs redeploying** — a revert of the merge is sufficient to roll back.

---

## 11. Out of scope

- Any change to the counted-set rule itself (`implementer_doing_capacity_count`'s `!is_delivered` filter) — that is PR #1303, already live.
- Any change to the Tasks API's `delivery_evidence_blocks_qa` function or to the `qa_agent` row's derivation.
- The capacity limit value (`IMPLEMENTER_DOING_CAPACITY = 2`).
- Task `0d017d05`'s own closure: once this fix lands, the code-task lobster can advance it to `doing` -> `acceptance` and the `qa_agent` row re-appears for Ash. That promotion is a lobster sweep, not a Rowan action.
