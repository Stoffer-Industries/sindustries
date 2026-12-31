# Tech design — a revoked `tech_design` approval must not surface the Quinn handoff on the ready→doing gate

- **Task:** `14d96fa1-c8d2-4be4-87a1-3401630776a1` — "💻 feature-task: a revoked tech_design approval must not surface the Quinn handoff on the ready→doing gate"
- **Follow-up to:** task `3870f532-c49e-4e67-94eb-c946e790696f` (merged PR #1302, `acd5ed85`)
- **Repos:** `Stoffer-Industries/sindustries` (Rust lobster `agents/workflows/feature-task`, Tasks API `services/tasks-api`)
- **Branch:** `task-14d96fa1-revoked-tech-design-gate-handoff`
- **Worktree:** `/Volumes/WD1/worktrees/rowan/task-14d96fa1-revoked-tech-design-gate-handoff`
- **Base:** `origin/main` @ `acd5ed85` ("fix(tasks): route revoked tech designs to delivery owner")
- **Status:** design only — no implementation started
- **Doc path:** `docs/specs/feature-task-revoked-tech-design-gate-handoff-tech-design.md` (on the implementation branch, not a separate PR)

---

## 1. Problem statement

PR #1302 fixed **one** surface of the revoked-design defect: the attention stack.
`workflow_attention_owner` (Rust) now resolves a `ready` task whose structured
`tech_design` approval row is `revoked` to the **delivery owner** instead of Quinn,
so the head no longer oscillates back to the reviewer
(`agents/workflows/feature-task/src/spec_check_ready.rs:452-470`).

Two **other** surfaces still claim Quinn owns the next move on a revoked design,
and both are on the gate that actually blocks the transition:

1. **The gate's failure text.** The ready→doing check collapses "missing" and
   "revoked" into one message — *"Structured `tech_design` approval is missing or
   not approved."* — which reads as "Quinn has an approval to give".
2. **The gate's handoff.** The same stage unconditionally hands the gate to the
   `tech_design_approver` role, whose configured owner **is Quinn**
   (`services/tasks-api/src/config/workflowHandoffs.ts:3`, `:44`).

And a third surface, on the service side, is what actually renders the live
"Quinn owns this" row:

3. **The derived `workflowGates` row.** The Tasks API *derives* a
   `tech_design_gate` row for every task sitting in the actionable status for an
   approval type it does not hold, with the owner taken from the static
   role→owner map — `tech_design: 'Quinn'`
   (`services/tasks-api/src/routes/tasks/_mapper.ts:151-168`,
   `services/tasks-api/src/config/requiredApprovals.ts:78`, `:104-105`).

Surface 3 is why the live instance still shows Quinn:

```
task 0d017d05  status=ready  taskType=code  tech_design approval = revoked
workflowGates = [{ roleId: "tech_design_gate", owner: "Quinn",
                   gate: "tech_design", reason: null, state: "outstanding" }]
```

A revoked approval is a design **the reviewer cannot grant**: the implementer owes a
*fresh* design. Saying "Quinn must approve" is not merely stale wording — it points
the next actor at a review that cannot happen, and it holds the task in the
reviewer's queue instead of the implementer's.

## 2. Live evidence (verified on `origin/main` @ `acd5ed85`, 2026-12-23)

### 2.1 The Rust gate, feature-task path (`ready` → `doing`)

`agents/workflows/feature-task/src/spec_check_ready.rs`, `ready_checks` (`:191`):

```rust
219  if product_spec_parsing::tech_design_url(&env.task).is_none() {
220      failures.push("Missing task comment `[tech-design] <url>`.".to_string());
221  }
222  if !product_spec_parsing::tech_design_approved_structured(&env.task) {
223      failures.push("Structured `tech_design` approval is missing or not approved.".to_string());
224  }
...
241  transition_or_block(
...
247      Some(workflow_handoff(
248          "tech_design_approver",
249          "tech_design",
250          "Tech design approval is required",
251      )),
```

`tech_design_approved_structured` (`:439-441`) is a boolean, so `revoked` and
`missing` are indistinguishable at `:222`. The helper that *can* distinguish them
already exists and was added by #1302
(`agents/workflows/feature-task/src/product_spec_parsing.rs:450-457`):

```rust
450  pub(crate) fn tech_design_approval_state(task: &Task) -> Option<&str> { … }
455  pub(crate) fn tech_design_approval_revoked(task: &Task) -> bool {
456      tech_design_approval_state(task).is_some_and(|state| state == "revoked")
457  }
```

Its own doc comment (`:443-449`) already states the rule this task must implement:
*"`revoked` and `pending` both fail `tech_design_approved_structured`, but a revoked
approval is a design the reviewer cannot grant, so a FRESH design is owed by the
implementer (task `3870f532`)."*

### 2.2 The Rust gate, code-task path (`open` → `ready`)

Code tasks run the tech-design gate one stage earlier, in
`code_task_tech_design_check` (`:292`), and carry the **same two defects**:

```rust
325  } else if has_tech_design && !has_tech_design_approved && !has_waiver {
326      failures.push("Structured `tech_design` approval is missing or not approved.".to_string());
327  }
...
334      Some(workflow_handoff(
335          "tech_design_approver",
336          "tech_design",
337          "Tech design approval is required",
338      )),
```

This is the path that matters for the live instance: `0d017d05` is `taskType: code`
and its design was revoked. A fix that touches only `:222` would leave the code-task
lane — the lane this task's own siblings live in — still handing the gate to Quinn.

### 2.3 The service-side derived gate row

`services/tasks-api/src/routes/tasks/_mapper.ts`:

```ts
151  const requiredApprovalTypes = options?.requiredApprovalTypes ?? [];
152  const gateOwnersByType = options?.gateOwnersByType ?? {};
153  const approvedTypes = new Set(
154    (task.approvals ?? [])
155      .filter((a) => a?.state === 'approved' && !a.revokedAt)
156      .map((a) => a.type)
157  );
158  const derivedGates = requiredApprovalTypes
159    .filter((approvalType) => ACTIONABLE_STATUS_BY_APPROVAL_TYPE[approvalType] === task.status)
160    .filter((approvalType) => !approvedTypes.has(approvalType))
161    .filter((approvalType) => approvalType !== 'qa_agent' || task?.deliveryEvidenceBlocksQa !== true)
162    .map((approvalType) => ({
163      roleId: `${approvalType}_gate`,
164      owner: gateOwnersByType[approvalType] ?? null,
165      gate: approvalType,
166      reason: null,
167      state: 'outstanding' as const
168    }));
```

`ACTIONABLE_STATUS_BY_APPROVAL_TYPE` (`:119-124`) maps `tech_design` → `'ready'`, and
`requiredApprovals.ts:105` puts `tech_design` in the **code** task's required set
(`code: ['tech_design', 'qa_agent', 'accepted']`; feature at `:104`). So for a
`ready` code task with a **revoked** `tech_design` row: the row is not in
`approvedTypes` (filter `:160` passes it), the status matches (`:159`), and
`gateOwnersByType['tech_design']` is `'Quinn'`
(`requiredApprovals.ts:78`; `workflowHandoffs.ts:44`) — producing exactly the live
row quoted in §1.

The `revoked` state is **not consulted anywhere in this derivation.** A revoked row
and a pending row derive the same Quinn-owned gate.

### 2.4 What #1302 already fixed (and did not)

`spec_check_ready.rs:452-470` — the attention-stack resolver:

```rust
454  "ready"
455  if !product_spec_parsing::tech_design_approved_structured(task)
456  && !product_spec_parsing::tech_design_waived(task) =>
457  {
458      if product_spec_parsing::tech_design_approval_revoked(task) {
459          // A revoked approval is a design the reviewer cannot grant:
460          // the implementer owes a FRESH design, so Quinn must not hold
461          // the head (task `3870f532`). …
466          task.assignee.clone()
467      } else {
468          Some("Quinn".to_string())
469      }
```

This is the **pattern to mirror**: the revoked case resolves to the delivery owner
(`task.assignee`), the pending case to `Quinn`. Note the comment at `:460-465`
explains why it cannot simply return `None` — the removal branch needs a positive
predicate. The same constraint applies to the derived gate row in §2.3: returning
`owner: null` is not the same as removing the row, so the design below keeps a
**positive** owner (the assignee) and omits the row only when there is no assignee.

### 2.5 The handoff-clearing path already exists

`transition_or_block` (`:1058`) patches the handoff on the block path:

```rust
1121  if !args.dry_run {
1122      api_client::api_patch::<Task>(
1123          &args.base_url,
1124          &env.task.id,
1125          json!({"workflowHandoff": handoff_on_block}),
1126      )?;
```

`handoff_on_block` is `Option<ActiveWorkflowHandoff>`; `None` serialises to JSON
`null`, and the API treats `workflowHandoff: null` as a **clear**
(`services/tasks-api/src/routes/tasks.ts:882-888`; `null` is accepted by
`normalizeWorkflowHandoff`, `services/tasks-api/src/routes/tasks/_validation.ts:51-56`).
The success path already does exactly this (`:1083`,
`json!({"status": next_status, "workflowHandoff": Value::Null})`).

So "do not hand the gate to Quinn on a revoked design" needs **no new API surface**:
passing `None` both stops the Quinn handoff and retires any stale persisted one.

**Constraint discovered while scoping:** `WORKFLOW_HANDOFF_ROLE_IDS` is a fixed set
(`workflowHandoffs.ts:55-57`; validated at `_validation.ts:56`), and
`WORKFLOW_HANDOFF_ROLE_OWNERS` is a **static** role→owner map (`:1-5`). There is
therefore no way to express "the handoff role is whoever the assignee is" as a role
id — the delivery owner is per-task data, not a configured role. This design
consequently **does not invent a `delivery_owner` role**; it clears the handoff and
lets the assignee-resolved surfaces (§2.3, §2.4) carry the ownership.

## 3. Acceptance criteria → planned verification

| AC | Planned change | Verification | Where |
|---|---|---|---|
| **AC1** — a revoked `tech_design` row must not produce a "Quinn must approve" failure text or a `tech_design_approver` handoff at the gate; the failure text and handoff role must distinguish revoked from missing/pending and name the implementer (fresh design owed) | §4.1 (feature path) + §4.2 (code path) | Unit: revoked row ⇒ failure text contains "revoked" + "fresh tech design" + the assignee's name, and does **not** contain "missing or not approved"; revoked row ⇒ the patched payload carries `workflowHandoff: null` and no `tech_design_approver` role id. Negative control: pending row ⇒ today's text and today's Quinn handoff are unchanged | `agents/workflows/feature-task/src/spec_check_ready.rs` unit tests (mirroring #1302's revoked-arm test shape at `:1400-1429`) |
| **AC2** — the outstanding `tech_design_gate` workflow-gate row for a revoked-design task must be owned by the delivery owner (assignee) or absent entirely — never `Quinn` | §4.3 (service derivation) | Unit: `mapTask` with a revoked `tech_design` row + `status: ready` ⇒ derived gate `roleId: "tech_design_gate"`, `owner: <assignee>`; with a pending row ⇒ `owner: "Quinn"` (unchanged); with a revoked row and no assignee ⇒ the gate row is absent. Plus a route-layer test that the live-shaped task never yields a Quinn-owned `tech_design_gate` | `services/tasks-api/test/` (existing coverage to extend: `workflowGatesRouteLayer.test.ts:730-735`, `taskAttentionOwners.test.ts:93`) |
| **AC2 (regression)** — consistent with 3870f532's attention-stack fix | no change to `workflow_attention_owner` | The revoked arm still resolves to `task.assignee` (`:458-466`); a test asserts the attention head and the derived gate owner now agree | `spec_check_ready.rs` unit test + `services/tasks-api/test/` |
| **Live verification** | deploy | Re-read `0d017d05`'s `workflowGates` from the live API ⇒ owner is `Rowan` (or absent), never `Quinn`; the attention stack stays `["Rowan"]` | production read after deploy |

## 4. Implementation plan

### 4.1 Rust — feature-task `ready_checks` (`spec_check_ready.rs`)

1. Branch the failure at `:222` on `product_spec_parsing::tech_design_approval_revoked(&env.task)`:
   - **revoked** → `"The structured `tech_design` approval was revoked — a fresh tech design is owed by the delivery owner (<assignee>)."`
   - **missing / pending** → today's text, unchanged.
2. Pass `handoff_on_block = None` for the revoked case (`:247-251`), so no
   `tech_design_approver` role is written and any previously persisted Quinn handoff
   is cleared through the existing `{"workflowHandoff": null}` patch path (`:1121-1126`).
   The pending case keeps today's handoff verbatim.

### 4.2 Rust — code-task `code_task_tech_design_check` (`spec_check_ready.rs`)

The identical two changes at `:325-327` and `:334-338`, so the code-task lane (the
lane `0d017d05` and `3870f532` live in) behaves the same as the feature lane.

### 4.3 Service — derived gate owner (`services/tasks-api/src/routes/tasks/_mapper.ts`)

In the derivation at `:151-168`:

- Compute the set of **revoked** approval types from `task.approvals`
  (`state === 'revoked'`), alongside the existing `approvedTypes` set (`:153-157`).
- For `tech_design` with a revoked row, set the derived gate's `owner` to
  `task.assignee` (the delivery owner) instead of `gateOwnersByType['tech_design']`.
- If there is no assignee, **omit** the derived gate row for that type (AC2's
  "or be absent entirely" branch).

`roleId` stays `tech_design_gate` (`:163`) so the row remains machine-identifiable;
only its owner changes. `gate` and `state` are unchanged.

### 4.4 Where the rule lives (one rule, two languages)

The revoked-case rule now exists in three places: the Rust attention resolver
(`:458-466`, unchanged), the Rust failure/handoff text (§4.1-4.2), and the TS
derivation (§4.3). The first and third read the **same** `TaskApproval` rows, so
there is no second source of truth for the *data* — but the *rule* is duplicated.
This mirrors the existing, deliberate split (Rust reads rows; TS derives from rows;
`workflowHandoffs.ts:28-41` documents the mirror). **See Q2** — I recommend keeping
the split for this slice and pinning it with a cross-language test fixture, rather
than adding a new API surface for one rule.

## 5. Test plan

**Rust unit tests** (`agents/workflows/feature-task/src/spec_check_ready.rs`):

1. Revoked `tech_design` row + feature path ⇒ failure text names the revoked case
   and the assignee; the Quinn text is absent.
2. Revoked `tech_design` row ⇒ the handoff passed to `transition_or_block` is `None`
   / the patched payload is `{"workflowHandoff": null}`.
3. **Negative control** — pending `tech_design` row ⇒ today's failure text and
   today's `tech_design_approver` handoff, unchanged. (This is the guard against
   weakening the normal gate.)
4. No `tech_design` row at all (missing) ⇒ unchanged behaviour.
5. Code-task stage (`code_task_tech_design_check`) ⇒ cases 1-4 mirrored.
6. `workflow_attention_owner` revoked arm still resolves to the assignee; pending
   arm still resolves to Quinn.
7. A waiver (`[tech-design-not-required]`) on a revoked row still passes the gate
   (the code path's `has_waiver` branch, `:325`) — the revoked case must not
   *break* a task that has already waived the gate.

**Service unit/route tests** (`services/tasks-api/test/`):

8. `mapTask`: revoked `tech_design` row + `status: ready` ⇒ `workflowGates` contains
   `{ roleId: 'tech_design_gate', owner: '<assignee>', gate: 'tech_design', state: 'outstanding' }`.
9. `mapTask`: pending `tech_design` row ⇒ `owner: 'Quinn'` (unchanged).
10. `mapTask`: revoked row + no assignee ⇒ no `tech_design_gate` row.
11. Route-layer: a live-shaped task (the `0d017d05` shape) never yields a
    Quinn-owned `tech_design_gate` row.
12. The existing `qa_agent` gate derivation is untouched (`:161`).

**Live verification (after deploy):** re-read `0d017d05` from the production API and
confirm `workflowGates` no longer names Quinn and `attentionOwners` is still `["Rowan"]`.

**No E2E test.** Reason: this change has no app-facing surface — it alters a
workflow-gate derivation and two failure strings. An E2E test would have to
manufacture a revoked approval and then observe a queue/card rendering, which the
service-level tests cover directly and hermetically, at a disproportionate cost.

## 6. Out of scope (named here, not smuggled into this PR)

- **The `spec` gate (Tom).** The same revoked-vs-missing collapse plausibly exists
  for the `spec` approval type (`requiredApprovals.ts:104`, owner `Tom`). It is a
  separate defect on a separate approval type — recommended as its own task.
- **`qa_agent` and `accepted` gates.** Different owners (Ash, Tom) and different
  semantics; the `_mapper.ts:161` QA-suppression filter is deliberately preserved.
- **Changing `WORKFLOW_HANDOFF_ROLE_OWNERS` / `WORKFLOW_HANDOFF_ROLE_OWNERS`' static
  role→owner map.** The revoked case must not be expressed as a role at all (§2.5);
  the static map keeps its three entries unchanged.
- **The `content` / `research` task types** — no tech-design gate, no rows.
- **The code-task tech-design gate's optionality** (`[tech-design-not-required]`
  waiver) and the stage ordering of the code-task workflow — unchanged.
- **The `spec` approval's own workflow** and any change to `docs/systems/tasks.md`
  semantics (this PR only changes *which actor* a revoked design points at).
- **Any `services/` data-model or migration change.** §4.3 is a derivation change
  in an existing read path; no schema change, no new endpoint, no new auth.

## 7. Open questions for Quinn

- **Q1 — the task's `taskType` is `null`.** The task was created (2026-12-22T23:17:25Z,
  surfaced by Ash's QA pass on `3870f532`) with `taskType: null`, which the task queue
  classifies as **`UNCLASSIFIED`** ("task type 'none' has no action rule"). An
  unclassified task can never become a `topCandidate`, so it will not be surfaced
  automatically to anyone. Its sibling `3870f532` is `taskType: code`, and the
  required-approval sets differ between `code` and `feature`
  (`requiredApprovals.ts:104-105`). **Please set `taskType: code`** (or confirm
  `feature`). I did not set it unilaterally: the type selects the lobster workflow
  and the required-approval set, which is a routing decision, not a delivery one.
  *This does not block the design — the affected code paths for both types are in
  scope (§4.1-4.3).*
- **Q2 — rule placement.** Keep the revoked-case rule implemented locally in Rust and
  TS (my recommendation: no new API surface, pin with a shared fixture), or move it
  into the Tasks API as a derived field both sides read?
- **Q3 — revoked gate row: owner or absence?** AC2 permits "owned by the delivery
  owner **or** absent". I propose **owner = assignee**, falling back to absence only
  when there is no assignee — because a row with a positive owner is what the queue's
  gate-owner fallback and the card's "next responsibility" render read.
- **Q4 — scope of the revoked-vs-missing distinction.** Apply it only to
  `tech_design` (this task), or also to `spec` in the same PR? I recommend a
  separate task for `spec` (see §6).

## 8. Rollback

The change is confined to two Rust call sites and one TS derivation; reverting the
commit restores the previous behaviour exactly. No data migration, no persisted-state
change, no API contract change. The only persisted effect of a revoked-design sweep
after this PR is that `workflowHandoffRoleId` is cleared instead of being set to
`tech_design_approver` — which the next successful transition clears anyway
(`spec_check_ready.rs:1083`).

## 9. Risks

- **Risk: the pending path regresses.** The gate must still hold a `pending` design
  for Quinn. Mitigated by negative-control tests 3-4 and 9.
- **Risk: the derived gate and the attention stack disagree.** Both must resolve to
  the delivery owner for a revoked design. Mitigated by test 6 (Rust) and test 8 (TS).
- **Risk: clearing the handoff loses the "gate is open" signal.** It does not: the
  queue's fallback reads the *derived* `workflowGates` when the attention stack is
  empty, and the stack here is headed by the delivery owner (§2.4).
