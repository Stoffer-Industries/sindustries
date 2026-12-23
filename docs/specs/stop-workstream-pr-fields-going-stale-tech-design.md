---
status: approved
task_id: 0626a7b6-a82f-4a3b-9c05-70b9d2911f72
product_spec: "n/a"
shipped_pr: null
shipped_date: null
---

# Tech design — keep the Workstream `Branch:`/`PR:` fields fresh at PR-action time

**Status:** approved — Quinn's `tech_design` approval landed 2026-12-22T13:20:18Z and STANDS;
the Lobster promoted the task to `ready`/`doing` on 2026-12-23. The reviewer's four required
corrections to this document are applied in this same PR (see the `[tech-design-corrections]`
comment on the task).

| | |
|---|---|
| Task | `0626a7b6` — Stop Workstream Branch/PR fields going stale while PRs merge against a task |
| Repo | `Stoffer-Industries/sindustries` (primary); `Stoffer-Industries/workspace` (only if Quinn prefers the host-local ingress option in §2.2) |
| Service | `tasks-api` — one new write endpoint (`PATCH /tasks/:id/workstreams`). No new DB table, no new column, no migration |
| Branch | `task-0626a7b6-workstream-pr-freshness` |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-0626a7b6-workstream-pr-freshness` |
| Base | `origin/main` @ `ee44fc0a` |
| `.openclaw` changes | none — every slice lands in the `sindustries` repo; the only host-side artefact is a repository secret for the webhook job (§2.2) |

---

## 1. Problem

A task's `**Workstreams**` block carries a `Branch:` line and a `PR:` line. Both are supposed
to name the branch and pull request that deliver the task. Today they are updated by **one
prose instruction in a skill**, and nothing checks that it happened.

### 1.1 What the source actually says (read, not assumed)

- `agents/skills/dev/pr-open/SKILL.md` §5 "Update task workstreams" — the only instruction that
  fills those lines. It is a manual step: read the task, string-edit the description, PATCH it
  back. It sits *after* `gh pr create` / `gh pr ready`, so it is also the step most likely to be
  dropped when the command sequence fails or time pressure hits.
- `agents/skills/dev/pr-open/SKILL.md` §RULES — no rule says the PR action is incomplete without
  the workstream update, and there is no verification step that reads the field back.
- `agents/workflows/feature-task/src/product_spec_parsing.rs::parse_owner_workstreams` — the
  Lobster **parses** the `**Workstreams**` section, but only to decide that a section exists:
  `workstreams(&env.task).is_empty()` is a failure string ("Task description must include
  workstreams.") in `lobster_state.rs:349` and `verify_delivery.rs:858`. `parse_bulleted_workstream_items`
  captures `owner` and the raw `body`; it never parses `Branch:` or `PR:`.
  **Consequence: the `Branch:`/`PR:` values are record-only today. No gate reads them, so a
  stale value never blocks anything — it is simply a lie in the task card, and it is Tom who
  finds out.** That is the whole defect: the record is allowed to be wrong, and the reader has
  no way to know.
- `agents/workflows/feature-task/src/git_worktree.rs:47` — `TASK_ID_PREFIX_LEN = 8`, and
  `agents/skills/dev/pr-open/SKILL.md` §5 states the rule: the branch name is
  `task-{first 8 chars of the task UUID}-<slug>`. That is the only existing link from a branch
  back to a task.
- `services/tasks-api/src/routes/tasks.ts:857` — the only write path for a description is
  `PATCH /tasks/:id`, which takes the **whole** description verbatim and therefore
  **DETECTS** drift against the stored `specChecksum` via `descriptionHasSpecDrift`
  (`services/tasks-api/src/routes/tasks/_spec.ts:37`) — a changed AC text trips spec drift and
  flags approval revocation. The stored checksum itself stays **LOCKED**: it is only recomputed
  on an explicit `resyncSpecChecksum` (Tom/Quinn only — `services/tasks-api/src/routes/tasks.ts:914-920`).

### 1.2 The two measured cases (from the task record, read live)

- `feb028e2` — 6 days, 29 merged PRs, the `Branch:`/`PR:` lines stayed at task-creation state
  the whole time. It was eventually corrected **by hand, after the fact**.
- `a40542a6` — 3 PRs open, CI green, still draft, `Branch:`/`PR:` still `(pending)`. Same
  manual repair afterwards.

Both were repaired by the same *after-the-fact* act that the task explicitly rules out as the
fix: a human (or an agent under pressure) remembering to patch a string.

### 1.3 Why the obvious fix is wrong

The obvious fix is "add a periodic sweep that notices stale fields and corrects them". The task
forbids it, and the reason is sound: a sweep still leaves a window in which the record reads
wrong, and it makes the record's correctness depend on the sweep's cadence rather than on the
event that made the record wrong. The write has to happen **in the same action** that opens,
flips, or merges the PR.

---

## 2. Design

Two mechanisms, one write path.

```
GitHub PR event  ──►  (A) GitHub Actions job  ─┐
 (opened / ready / closed)                      ├──►  PATCH /tasks/:id/workstreams
                                                 │        (server-side, workstream lines only)
Rowan's PR command sequence  ──►  (B) skill script ─┘
```

- **(A) is the event-driven path** and is what satisfies AC1–AC3. It fires because GitHub said
  something happened, not because an agent remembered something.
- **(B) is the mechanical path**: the same write, executed by the command that performs the PR
  action, so the agent's own sequence updates the record too.
- Both converge on **one server-side write** so the record's shape is decided in one place.

### 2.1 The server-side write — `PATCH /tasks/:id/workstreams` (the core slice)

Today the writer must send the whole description back, so the server has to trust a caller to
have produced the AC text correctly. That is the actual hazard behind the stale-field problem:
the write is scary enough that agents skip it, and a botched write can trip spec drift and
revoke Tom's approval.

The new endpoint makes the write **safe enough that it cannot be skipped**:

- Request: `PATCH /tasks/:id/workstreams` with body
  `{"branch": "task-0626a7b6-workstream-pr-freshness", "pr": "https://github.com/.../pull/1310", "prState": "opened|ready_for_review|merged|closed"}`.
- The server parses the description's `**Workstreams**` block with the same shape the Lobster
  parses (`**Workstreams**` heading → top-level `- ` bullets → `Owner:` tag), and updates **only**
  the `Branch:` and `PR:` lines of the selected owner bullet.
- Every other byte of the description is written back unchanged. The caller never sends an AC
  text, so it cannot corrupt one. The AC text is byte-identical to what was stored, so
  `descriptionHasSpecDrift` reports no drift and no approval revocation is flagged. This endpoint
  never recomputes or resyncs the stored `specChecksum` — that stays LOCKED unless Tom/Quinn
  explicitly resyncs it.
- The write happens in one transaction against the row it read. A lost update (two concurrent
  writers) can at worst revert another workstream field; it can never revert the AC text.
- Selecting the owner bullet: the bullet whose `Owner:` matches the PR author/assignee; if there
  is exactly one bullet, that one; otherwise the endpoint returns `409` and writes nothing
  (an ambiguous task must not be silently mis-recorded).
- `PR:` may list several PRs (see `feb028e2`, which lists 29). The endpoint keeps the existing
  entries, de-duplicates, and appends/annotates the new one; it never truncates the list.
- Idempotent: replaying the same event twice yields the same description.

**Why an endpoint instead of extending `PATCH /tasks/:id`:** the general patch must keep
accepting a full description (other callers need it). The new endpoint is a *narrow,
purpose-built* write that is safe for an automated caller to use — which is what makes
mechanism (A) viable at all.

### 2.2 Mechanism (A) — the event-driven path

A GitHub Actions workflow in this repo, `.github/workflows/sync-task-workstream.yml`:

- Triggers: `pull_request` with `types: [opened, ready_for_review, closed]` (`closed` carries
  `merged: true` for a merge), plus `workflow_dispatch` for replay (§2.4).
- The job resolves the task from the PR head ref (`task-{8 chars}-<slug>` → task UUID prefix),
  reads the PR author and state, and calls the endpoint in §2.1.
- It fires on the GitHub event, so it runs even if the implementing agent is interrupted
  mid-workflow or forgets the step entirely — that is AC3's second clause, satisfied by
  construction rather than by convention.
- Fork PRs have no access to repository secrets; the job must detect that and **skip with a
  logged reason** rather than fail the workflow. Internal branches are the normal case.
- The workflow run itself is the audit trail: one delivery per event.

**Rejected alternative (named for the record):** extending `services/openclaw-edge` in the
`workspace` repo — the host-local ingress that already verifies GitHub's HMAC-SHA256 signature
for `push` deliveries (`services/openclaw-edge/server.mjs`, route `/github/webhook`). It is a
credible home for this: it is already the place where authenticated external events land. It is
rejected as the *primary* path for three reasons: (1) it lives in a different repo than the
Tasks API contract it consumes and than the skills it complements, so the change can never be
one PR; (2) it is host runtime infrastructure — deploying the change is a host operation, not a
merge, which puts a deployment in the critical path of an AC; (3) its replay path for AC4
requires forging a signed delivery rather than dispatching a workflow run. If Quinn prefers a
host-local ingress, §2.2/§6 records the swap.

### 2.3 Mechanism (B) — the mechanical path

- New script `agents/skills/dev/pr-open/scripts/set-task-workstream.sh` (and the matching
  `pr-process` call for the ready/merge steps), which resolves the task from the branch name
  and calls the same endpoint.
- `agents/skills/dev/pr-open/SKILL.md` is edited so the script is part of the same command
  sequence as `gh pr create` / `gh pr ready` — not an optional trailing step. The skill's
  existing RULES gain one line: the PR action is not complete until the workstream write
  succeeds (a failed write must fail the sequence, not be swallowed).
- `(B)` and `(A)` write the same values, so whichever lands first, the record is correct; the
  second is a no-op.

### 2.4 Replay harness (AC4)

The same workflow gains a `workflow_dispatch` trigger with inputs for the PR number and the
event kind. That makes "replay a historical PR event through the new mechanism" a first-class,
repeatable operation rather than a bespoke script:

- Replay `feb028e2`'s PR events (e.g. #1246 opened → #1290 merged) and `a40542a6`'s (#1293–#1295)
  through the workflow.
- Assert the task record's `Branch:`/`PR:` lines update **at the moment of the event** — the
  zero-day gap the 6-day history shows — and that the AC text of both tasks is byte-identical
  before and after.

---

## 3. Implementation plan (slices)

Each slice is independently testable, reversible and mergeable.

| Slice | Contents | Repo | Verifies |
|---|---|---|---|
| 1 | `PATCH /tasks/:id/workstreams` in `tasks-api` + unit tests (block parse, owner selection, ambiguity `409`, AC-text invariance, specChecksum invariance, idempotency, multi-PR list handling) + `docs/systems/tasks.md` section | `sindustries` | the write path is safe and narrow |
| 2 | `.github/workflows/sync-task-workstream.yml` (events + `workflow_dispatch` replay) + branch→task resolution + secret wiring | `sindustries` | AC1, AC2, AC3 |
| 3 | `pr-open`/`pr-process` script + SKILL.md edits (the mechanical path) | `sindustries` | AC1, AC2 (agent path) |
| 4 | AC4 replay against `feb028e2` + `a40542a6`, evidence recorded in the PR body | `sindustries` | AC4 |

Slice 1 is the only one that touches the service; it ships first and is useful on its own (the
agent path in slice 3 can call it immediately).

---

## 4. Test plan and AC verification matrix

| AC | Claim | Verification |
|---|---|---|
| **AC1** | A PR opened against a task populates `Branch:`/`PR:` in the same action, synchronously; no window where the PR exists but the task reads `(pending)` | Workflow `pull_request: opened` fixture → endpoint → read the task back **in the same run**: the field is already set. Negative control: the same event with no agent action still updates the record (proves it is event-driven, not agent-driven) |
| **AC2** | ready-for-review and merge update the field as part of the same action | `pull_request: ready_for_review` and `pull_request: closed` (merged) fixtures → field reflects the new PR state at event time; the merge fixture asserts the `PR:` entry is marked merged without a later pass |
| **AC3** | The mechanism does not depend on the agent choosing to run a manual script | The trigger is the GitHub event, asserted by the negative control in AC1 (the event fires with no agent in the loop) plus the workflow file having no agent-side prerequisite. The agent path (slice 3) is mechanical: the skill's own rule makes the PR action incomplete when the write fails |
| **AC4** | Demonstrated against `feb028e2` and `a40542a6`; replaying their PR-open/ready/merge events updates the task record immediately, zero-day gap | `workflow_dispatch` replay of each historical PR event for both tasks; assert the `**Workstreams**` block shows the branch/PR immediately after the event, and assert the AC text is byte-identical before/after (the endpoint may not touch it) |

Unit-level (slice 1): `tasks-api` unit tests for the block parser and the write; no Lobster
change is needed, and the existing Rust parser keeps working because the block shape is
unchanged (`parse_bulleted_workstream_items` still sees the same bullets).

---

## 5. Risks, hazards, rollback

- **Writing to task descriptions is the risky part.** Mitigation: the endpoint never accepts
  caller-supplied AC text; it rewrites only two lines; it refuses to write when the parsed AC
  text differs from the stored one; it writes in one transaction. Rollback: revert the endpoint
  — the field is a record, not a gate, so a stale value after rollback is the status quo.
- **A workflow that writes to production on every PR event** could surprise someone. Mitigation:
  it only acts when the branch matches `task-{8}-…` and the task exists; every other PR is a
  logged no-op. The endpoint's `409` on ambiguity is a skip, not a failure.
- **Concurrency.** Two PRs opened for the same task in the same second can race; the
  de-duplicating append makes the outcome order-independent for the `PR:` list.
- **Token exposure.** The webhook job needs a scoped service credential. It is a repository
  secret, never written into the repo, never echoed in logs. See §6 item 1 for the identity decision.
- **Scope creep into "which PR is the deliverer?"** — the task record legitimately lists many
  PRs per task; this change records them, it does not adjudicate them.

---

## 6. Open questions for Quinn

1. **Service identity for the webhook.** The Tasks API authorises automated writers as service
   principals (`services/tasks-api/src/middleware/approvalAuth.ts` — `feature_task_lobster`,
   `brain_spec_reconciler`). Propose a **new, narrowly-scoped service actor**
   (`workstream_sync`) whose credential may call *only* `PATCH /tasks/:id/workstreams` and no
   general description write. Alternative: reuse `feature_task_lobster` (broader than needed).
   Decision needed before slice 1's auth wiring.
2. **Primary trigger.** Recommended: GitHub Actions in this repo (§2.2). Alternative:
   `services/openclaw-edge` in the `workspace` repo (§2.2 "Rejected alternative"). Quinn's call.
3. **`PR:` field format.** Keep a de-duplicated comma-separated list with per-PR state
   annotations (proposed), or only the most recent PR (simpler, loses history)?
4. **Safety net.** A periodic drift sweep is explicitly *not* a substitute for AC1/AC2, but may
   be added later as a backstop. Proposed: out of scope for this task unless Quinn wants it.
5. **Historical repair.** Sibling tasks whose fields are stale today (`feb028e2`, `a40542a6`
   are already repaired by hand) are not to be migrated by this task. Confirm.

---

## 7. Out of scope

- The Lobster's "task description must include workstreams" existence check — unchanged.
- Migrating or back-filling stale `Branch:`/`PR:` values on historical tasks.
- Deciding which PR is *the* deliverer for a task, or changing `[implementer-prs]` semantics.
- Any change to task AC text, approval rows, or the `specChecksum` contract.
- `apps/tasks/SPEC.md`: the task card already renders workstream text; only the freshness of its
  source changes, so no user-visible behaviour change is expected. Verified again at
  implementation time before the PR goes ready-for-review.
