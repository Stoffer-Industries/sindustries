---
status: draft
task_id: 7ff4180d-65da-4e5e-8409-867cd3fea1ab
product_spec: n/a (internal tooling)
shipped_pr: null
shipped_date: null
---

# Review-Subagent Completion Guard — Tech Design

## Links

- Task: `7ff4180d-65da-4e5e-8409-867cd3fea1ab` — "💻 A spawned review subagent that ends without a report must not count as a completed review" (code task, `open`, medium, assignee Rowan)
- Task API: `http://localhost:4001/api/v1/tasks/7ff4180d-65da-4e5e-8409-867cd3fea1ab`
- Incident registry entry: `deep-review-subagent-completed-without-report` in Quinn's registry (`brain/state/quinn-ops-state.json`, class `subagent-runtime/silent-completion`, watching / low / `needsTom: false`) — it is the entry that must stop being re-armed once this lands
- Original observation: Quinn's subagent session `agent:quinn:subagent:b37e4123-42b6-4a99-a328-656c05d949be` (run `6eb3333-3651-4ecd-a5a0-d06042287350`, `pr889-deep-review`) ended with no report
- Adjacent tasks, explicitly NOT this one: `7a24c653` (`[tech-design-not-required]` waiver case in the derived `tech_design` gate) and `3870f532` (revoked `tech_design` approval case in `agents/workflows/feature-task/src/spec_check_ready.rs`) — different failure modes, different layers, non-overlapping file sets

## Scope

- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-7ff4180d-review-subagent-no-report` (from `origin/main` @ `acd5ed85`)
- Worktree: `/Volumes/WD1/worktrees/rowan/task-7ff4180d-review-subagent-no-report`
- Primary code surfaces:
  - `agents/lib/review_completion_guard.py` (**new**) — the shared guard: payload classification, fail-closed verdict, respawn instruction, durable marker writer, CLI
  - `agents/lib/test_review_completion_guard.py` (**new**) — planted-payload regression tests
  - `agents/skills/dev/pr-deep-review/SKILL.md` — the guard step, the respawn instruction, the transcript fallback
  - `agents/skills/dev/pr-review/SKILL.md` — the same guard step (it is the skill that triggers the deep review)
  - `docs/systems/agent-orchestration.md` — the durable contract: "a review is complete only when the completion carried a report"

No service, table, model, route, worker, cron or external integration is added. The change is entirely in the shared agent-lib / skill layer.

## Product intent

The class being fixed is a **silent success**: a spawned review subagent ends its run with no report, and the caller — having nothing to publish — reports the review as done. The review never happened, but every downstream signal says it did. The incident registry entry is re-armed on each pass because the class leaves no artefact to point at.

The product goal is narrow and mechanical: **a review completion that carries no report must be classified as a FAILED review, must leave durable evidence, and must trigger a defined fallback — never read as a clean pass.** This design does not change what a review concludes, does not change any review criterion, checklist or approval standard, and does not touch the OpenClaw runtime.

## Problem and observed mechanism

- A spawn returns a completion event. When that event carries no findings, the caller has nothing to publish, so the review is reported as done.
- The mitigation applied by hand each time: re-spawn with an explicit "always produce the final report even if you run out of time" instruction, and read the child transcript via `sessions_history` on the child session key when the completion carries no findings. Neither step is mechanical, so neither happens reliably.
- The observation channel for this class is a **pruning** session store (Quinn's per-agent `openclaw-agent.sqlite` `session_nodes` table shrank between probes and the original session/run rows were pruned away). A guard that only looks at the session store cannot both detect and prove the class — it must leave its own durable marker.

Today **no repo skill instructs a subagent spawn** (a scan of `agents/skills/**/SKILL.md` for spawn instructions returns only `agents/skills/ops/factory-retro/SKILL.md`, which spawns a retro agent, not a review). The deep-review subagent is spawned at runtime by the agent following `agents/skills/dev/pr-deep-review/SKILL.md`, which today is a checklist only. That is precisely why the check must live in shared code the skill **executes**, not as prose inside the skill: prose is what failed here.

## Service boundary and data ownership

- **Domain ownership:** this is agent-orchestration behaviour. The owning artifact is the **shared agent lib + skill boundary** in this repo (`agents/lib/`, `agents/skills/`), not a service, not a database row, not UI state.
- **Why existing services are not appropriate:** `tasks-api` owns task state and approvals; this failure is not a task-state defect, and adding a route or table would create a second source of truth for "did the review produce a report". `brain/state/quinn-ops-state.json` (Quinn's incident registry) records the **class**, not per-run guard markers, and is owned by Quinn's heartbeat, not by the review path.
- **Data ownership:** the guard owns exactly one piece of durable data — an append-only **marker row** per reportless completion. It is written by the guard itself, so a recurrence survives session-row pruning.
- **Direct consumers:** every skill that spawns a review subagent (today `pr-deep-review`, reached through `pr-review`); Quinn's incident sweep, which can cite the marker file as evidence that the class is now detectable and owned.
- **Migration plan for temporary placements:** none. The guard is the final shape: one implementation, one invocation contract, every caller uses the same code path.

## `.openclaw` boundary notes

Two things this design needs live **outside** this repo and are therefore explicitly boundary-crossing:

1. **The marker file.** The guard writes its durable marker to `${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}/brain/state/review-completion-guard.jsonl` (append-only JSONL, one row per reportless classification). That path is in the **workspace** repo's tree, not this repo's. The guard creates it on first write and never edits or rewrites existing rows. Callers may override the path (`--marker-path`); the guard must refuse to write anywhere that is not an explicit `.jsonl` path it was given.
2. **`sessions_history` on the child session key.** The transcript fallback is performed by the caller using the OpenClaw runtime tool. The repo-side guard cannot call it and does not try to: the guard classifies the completion payload, and the **caller** (the agent) performs the transcript read and the report synthesis. The guard's job is to make the "no report" verdict mechanical and the two fallback paths reachable and specified.

No OpenClaw runtime patch is proposed (and none is permitted by the task scope).

## Implementation plan

### Slice 1 (this branch) — the guard, its wiring, its test

**1. `agents/lib/review_completion_guard.py` (new)**

Public API:

- `classify_completion(payload: object) -> CompletionVerdict` — the mechanical check. Extracts candidate report text from the completion payload's report-bearing fields and classifies:
  - `REPORT_CARRIED` — a non-empty report body (or a non-empty findings collection) was present.
  - `REPORTLESS` — every report-bearing field was absent, empty, or whitespace-only.
  - `INDETERMINATE` — the payload is unparseable, or carries no recognisable report field at all.
  - **Fail-closed rule: `REPORTLESS` and `INDETERMINATE` both mean "the review did not complete".** An unparseable payload must never read as a clean pass; that is the whole point of the class.
- `select_fallback(verdict, *, transcript_available: bool) -> Fallback` — the reachable fallback choice:
  - `RESPAWN` — the caller re-spawns with `RESPAWN_INSTRUCTION`.
  - `TRANSCRIPT` — the caller reads the child transcript via `sessions_history` and synthesises the report.
  - `TRANSCRIPT_THEN_RESPAWN` — the caller does both when a transcript exists but carries no findings.
  - A report-carrying verdict selects no fallback.
- `RESPAWN_INSTRUCTION` — the constant carrying the exact text "always produce the final report even if you run out of time", so the instruction exists in code (one source of truth) and is asserted by the test rather than retyped per skill.
- `record_reportless_marker(marker_path: Path, row: dict) -> None` — appends the durable marker row: timestamp (UTC), child session key, run id, PR number (when known), task id (when known), verdict, and the reason. Append-only; creates the parent directory if missing.
- CLI: `python3 -m agents.lib.review_completion_guard --payload <file> --child-session <key> [--run-id <id>] [--pr <n>] [--task <uuid>] [--marker-path <path>] [--transcript <file>]`
  - Prints a JSON verdict on stdout.
  - Exit `0` = report carried (the review may proceed).
  - Exit `2` = reportless or indeterminate → the caller MUST treat the review as failed and take the selected fallback.
  - Exit `3` = the payload could not be read at all → also fail-closed (never a clean pass).

**2. `agents/skills/dev/pr-deep-review/SKILL.md` — the guard step (executable, not prose)**

Add a step between "Compile findings" and "Submit verdict":

- The spawn completion payload is written to a file and passed to `python3 -m agents.lib.review_completion_guard --payload <file> --child-session <key> ...`.
- Exit `0` → the review may proceed to "Submit verdict".
- Exit `2`/`3` → **the review is FAILED, not clean.** The caller must (a) take the fallback the verdict selects, (b) re-spawn with `RESPAWN_INSTRUCTION` and/or read the child transcript via `sessions_history` on the child session key and synthesise the report, and (c) never file a clean verdict on the strength of a reportless completion.
- The guard command, the exit-code semantics and the fallback are stated once, here, by reference to the shared library — the skill does not re-implement the rule.

**3. `agents/skills/dev/pr-review/SKILL.md` — the same guard step.** `pr-review` is the skill that triggers the deep review, so it must carry the guard too; the two skills call the same shared library, so there is one implementation.

**4. `agents/lib/test_review_completion_guard.py` (new)** — unittest, discovered by the existing CI step `python -m unittest discover -s agents/lib -p 'test_*.py'` (`.github/workflows/ci.yml:133`; `agents/lib` is already on that job's path list). Tests:

- **Planted empty-body completion** → `REPORTLESS`, `select_fallback` returns a respawn/transcript fallback, and the marker row is written and readable back. This is the negative control: it plants the thing the assertion is supposed to catch.
- **Planted report-bearing completion** → `REPORT_CARRIED`, no fallback selected.
- **Planted malformed payload** → `INDETERMINATE`, and the fail-closed rule makes it a failure, not a pass.
- **Fallback reachability** — with a planted transcript that also carries no findings, `TRANSCRIPT_THEN_RESPAWN` is selected and the respawn instruction string is present in the returned instruction (so the instruction cannot silently rot).
- **Marker durability** — the marker row survives independently of any session store (the test asserts the row is on disk with its fields; it asserts nothing about `session_nodes`).
- **Wiring test** — every review-spawning skill listed in a single registry inside the guard module (today `pr-deep-review` and `pr-review`) must contain the guard invocation; adding a new review-spawning skill without wiring it fails this test. This is what makes "the check lives in shared code that every spawning skill uses" mechanically enforced rather than asserted in prose.
- **Pre-fix behaviour** — against the pre-fix tree there is no `agents.lib.review_completion_guard` module at all, so the test module fails at import; the guard's absence is the failure, not a silently passing assertion.

**5. `docs/systems/agent-orchestration.md` — durable system doc update.** One section stating the contract: *a review is complete only when its completion carried a report; a reportless completion is a failed review with a durable marker and a defined fallback*. This is the durable home for the rule; the tech design is historical record.

### Explicitly out of scope for slice 1

- Any change to review criteria, checklists, approval standards, or the `qa_agent` gate.
- Any change to the OpenClaw runtime.
- Anything touching `7a24c653` (waiver gate) or `3870f532` (revoked `tech_design` approval) — different layers, non-overlapping files.
- Resolving Quinn's incident entry: that is Quinn's registry write once the guard is live and has produced its first marker; this design only makes the class detectable and owned.

## Data model / API contract changes

**None.** No schema, no migration, no route, no DTO change, no service contract. The only new persisted artifact is the append-only marker file described under `.openclaw` boundary notes. The Tasks API is used read-only by nothing here; the guard takes its inputs as files and flags.

## Workflow, cron and skill changes

- **Skill changes:** `pr-deep-review` and `pr-review` gain one executable guard step each (§ Implementation plan 2 and 3). Both call the same shared library, so the rule has one implementation.
- **Cron changes:** none. No new schedule; the guard runs inside an existing review turn.
- **Workflow changes:** none. No Lobster workflow state machine is touched; this task is not a Lobster-delivered delivery-evidence path.

## Test plan — acceptance-criterion verification matrix

| AC | Verbatim AC text | Verification | Layer |
|---|---|---|---|
| 1 | **A reportless completion is not a completed review.** Every spawn of a review subagent (starting with the `pr-deep-review` skill, `agents/skills/dev/pr-deep-review/SKILL.md`) must be followed by a MECHANICAL check that the completion carried a report/findings. A completion with an empty body (or with no findings payload) must be classified as a FAILED review and surfaced as such — never as a clean pass. The check must live in shared code that every spawning skill uses, not as a prose reminder inside one skill. | `agents/lib/test_review_completion_guard.py`: a planted empty-body completion is classified `REPORTLESS` and the CLI exits `2` (fail), never `0`; the `INDETERMINATE` case also fails closed. The "shared code, not prose" half is enforced by the wiring test — every skill in the guard's skill registry must invoke `agents.lib.review_completion_guard`, and the rule exists once, in `agents/lib/review_completion_guard.py`. | unit (`unittest`, `agents/lib`) — no E2E is possible: the failure mode is an agent's in-turn behaviour, not an app flow with a user-visible surface, so the lowest honest layer is the shared library plus the skill-wiring assertion |
| 2 | **The fallback is specified and reachable.** The re-spawn prompt must carry the explicit instruction "always produce the final report even if you run out of time", and the caller must be able to read the child transcript (`sessions_history` on the child session key) to synthesise the report when the completion event carries no findings. Both paths must be exercised by the implementation, not only described. | The instruction lives in code as `RESPAWN_INSTRUCTION` (single source of truth) and is asserted verbatim by a test, so it cannot rot or be retyped differently per skill. `select_fallback` returns `RESPAWN` when there is no transcript and `TRANSCRIPT`/`TRANSCRIPT_THEN_RESPAWN` when there is, and the skill step states the `sessions_history` call on the child session key and the synthesis duty. A test exercises both paths with planted inputs. | unit (`unittest`, `agents/lib`) — the `sessions_history` read itself is an OpenClaw runtime action performed by the caller, so the repo-side test asserts the path is specified, selected and reachable, not that the runtime was called |
| 3 | **The guard leaves durable evidence.** The guard must record its own marker (task comment, run artefact, or state row) when it classifies a completion as reportless, so a recurrence is visible after the session rows are pruned. It must not depend on the pruning session store for its own audit trail. | A planted reportless completion makes `record_reportless_marker` append a row to the marker JSONL; the test reads the row back and asserts its fields (timestamp, child session key, run id, verdict). The test asserts nothing about any session store, and the marker path is outside the session store by construction. | unit (`unittest`, `agents/lib`) |
| 4 | **A regression test.** A completion event with an empty body must fail the new check (and the re-spawn/transcript fallback must be taken), and the test must fail against the pre-fix behaviour. The test must use a planted completion payload, so the guard is proven to still look — the same shape as a negative control that plants the thing the assertion is supposed to catch. | The planted-empty-body case is the negative control (plant the empty body → assert failure → assert the fallback is selected). Against the pre-fix tree the guard module does not exist, so the test module fails at import — the pre-fix behaviour is a missing check, which the test cannot pass. | unit (`unittest`, `agents/lib`) — the CI step `python -m unittest discover -s agents/lib -p 'test_*.py'` already runs this file |

Acceptance beyond the numbered ACs: the incident registry entry `deep-review-subagent-completed-without-report` stops being re-armed once the guard is live and has produced its first marker row. That is Quinn's registry write, not Rowan's code change; this design makes it possible by leaving the evidence the registry needs.

## Open questions and risks

1. **Open — the exact completion payload shape.** The runtime's completion payload shape is not contractually documented in this repo. Risk: a field-name mismatch makes a report-carrying completion classify as reportless (a false failure). Mitigation: the guard treats *unknown field sets* as `INDETERMINATE` → fail-closed, and the candidate-field list is a single constant in the module, so one edit fixes it once the shape is known. Decision needed from Quinn/Tom: none blocking for slice 1.
2. **Open — where the marker file lives.** Defaulting to the workspace's `brain/state/` is a cross-repo write. Mitigation: the path is caller-overridable and the guard writes nothing into this repo's tree at runtime. Decision needed: Quinn's view on whether the workspace's `brain/state/` is the right home, or whether the marker should live in this repo's `brain/ops/` instead.
3. **Risk — fail-closed can produce false failures.** A report-carrying completion misread as reportless would fail a review that was fine. Mitigation: the candidate-field list is generous (body text, findings collection, summary, final message) and the verdict prints which field it read, so a false failure is diagnosable in one line.
4. **Risk — the wiring test can drift.** A new review-spawning skill added later must be registered in the guard's skill registry. Mitigation: the test fails when an unregistered skill file contains the spawn marker, so the registry cannot silently fall behind.
5. **Risk — the guard is a step in a prompt, not a hook.** Nothing in the runtime *enforces* that the guard runs; a skill that forgets to call it is unenforced. Mitigation: the guard is one command with an unambiguous exit code, the skill states it as a numbered step between "Compile findings" and "Submit verdict", and the wiring test proves the step is present in every spawning skill. Full enforcement would need a runtime hook, which this task explicitly excludes.
6. **Note — the class's observation channel is pruning.** The original evidence for this class is already gone from the session store, so there is no reproduction to assert against. The planted payload is therefore the only honest test double, which is exactly what AC4 asks for.
