# Tasks

**Type:** System reference (data plane + workflows)
**Last updated:** 2026-12-23 (narrow Workstream `Branch:`/`PR:` write section, task 0626a7b6)
**Owner:** Rowan (engineering) · Quinn (workflow orchestration) · Tom (product)
**Repos:** `Stoffer-Industries/sindustries`
**App spec:** `apps/tasks/SPEC.md`

---

## Purpose

This doc is the single source of truth for everything task-shaped at Sindustries: the Tasks API (data plane and Tasks app), the shared task lifecycle, and the three workflows that orchestrate each `taskType` end-to-end (`feature`, `code`, `content`). Read it first when touching tasks API endpoints, task lifecycle rules, or any of the three workflow pipelines.

Feature-task Lobster stages treat external evidence reads as a run-level
precondition. If GitHub PR body, review, or similar inspection fails because of
rate limiting, authentication, network, or another infrastructure error, the
stage exits non-zero before mutating task status, attention owners, or blocker
comments. The feature-task batch runner stops the sweep on that marked failure
and retries after the dependency recovers; an unreadable PR is not evidence
that ACs are missing.

Cross-cutting references:

- `docs/systems/agent-orchestration.md` — wider agent map.
- `docs/systems/bookmark-workflow.md` — bookmark-driven spec intake (parallel pipeline).
- `docs/systems/content-factory.md` — content factory context.

If you are looking for a workflow-specific subsystem (auto-post, content scheduler, etc.), prefer the matching system doc; this doc covers what is common to **every** task, not features that one workflow adds on top.

---

## Section index

1. [Architecture (Tasks API + Tasks app)](#architecture-tasks-api--tasks-app)
2. [Service boundary](#service-boundary)
3. [Data model](#data-model)
4. [Task lifecycle](#task-lifecycle)
5. [API surface](#api-surface)
6. [Consumers and runbook](#consumers-and-runbook)
7. [Workflows: feature / code / content](#workflows-feature--code--content)
8. [Shared workflow contract](#shared-workflow-contract)
9. [`.openclaw` boundary](#openclaw-boundary)
10. [Common failure modes](#common-failure-modes)
11. [Related specs, tasks, and PRs](#related-specs-tasks-and-prs)

---

## Architecture (Tasks API + Tasks app)

```
apps/tasks (React/Vite)
      │
      │ REST  http://localhost:4000 (dev)
      │       http://localhost:4001 (prodlike)
      ▼
services/tasks-api (Express + TypeScript)
      │
      │ Prisma ORM
      ▼
PostgreSQL
  sindustries_dev      (port 6432)
  sindustries_prodlike (port 7432)
```

The Tasks API is the single source of truth for task tracking. The frontend is a thin client — no local task state beyond a session's in-memory view.

### Description interaction contract (task `88cd00e0`)

The Tasks app classifies every click inside a rendered markdown description before acting on it, so an interaction target is never mistaken for an edit trigger. The classification is UI-local and changes no API contract: the description markdown and the checkbox index space remain exactly as they are, and the persisted format is unchanged.

* A click on a checkbox toggles that acceptance criterion and never enters inline text edit mode.
* A click on an acceptance-criteria **row** — the criterion's text — toggles that same criterion. The row is a hit target for its checkbox, not an edit trigger.
* A click on a URL opens the link (Cmd/Ctrl-click opens it in a new tab) and never enters inline text edit mode. The classifier never cancels the browser default, so native navigation is preserved.
* A click on any other description text enters inline text edit mode, and an explicit "Edit" control in the description header always does so.

The classifier's lookups are scoped to the markdown root. An unscoped ancestor lookup escapes the markdown and matches the surrounding application — a task card is rendered inside a backlog `<li>`, so an unscoped `closest('li')` resolves a plain-text click to that outer list item and toggles an acceptance criterion instead of entering edit mode.

---

## Service boundary

`services/tasks-api` owns task/workflow state only: tasks, comments, tags, dependencies, task lifecycle metadata, and workflow comments consumed by agents/lobsters.

It must not become the default backend for Mission Control or other apps. New product domains such as content scheduling/publishing, bookmarks, budget/finance, analytics, or agent incident reporting should expose their own service APIs and be called directly by the consuming apps/services. Budget/finance already has a separate service boundary in `services/budget-api`; related work should extend that service or justify a new finance-domain service, not land in `tasks-api`. Exceptions need an explicit service-boundary note in the tech design/PR explaining why the placement is temporary or domain-correct, plus an extraction path if temporary.

---

## Data model

### Task

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `title` | String | Required |
| `description` | Text | Nullable, rendered as markdown in UI |
| `status` | Enum | open, ready, doing, acceptance, done |
| `statusChangedAt` | Timestamp | Updated on every status change |
| `priority` | Enum | low, medium, high, urgent (default: medium) |
| `dueAt` | Timestamp | Nullable |
| `completedAt` | Timestamp | Set on → done, cleared on ← done |
| `assignee` | String | Reserved: Tom, Quinn, Rowan, Lox, Ivy |
| `archivedAt` | Timestamp | Soft delete |
| `blocked` | Boolean | True when unresolved `dependsOn` entries exist (manual flag) |
| `dependencyBlocked` | computed (not stored) | True when any `dependsOn` task has `status !== "done"` |
| `taskType` | Enum | content, code, research, feature (nullable) |
| `specChecksum` | String | Spec drift detection for feature tasks |
| `tags` | `TaskTag[]` | Ad-hoc, case-insensitive unique |
| `comments` | `TaskComment[]` | Agent durable comments + human notes |
| `dependencies` | `TaskDependency[]` | Blocking relationships |
| `approvals` | `TaskApproval[]` | Structured workflow-gate rows (see [Task ownership planes](#task-ownership-planes)) |
| `attentionOwners` | `TaskAttentionOwner[]` | Exceptional / unmodelled attention requests (see [Task ownership planes](#task-ownership-planes)) |

`taskType` is the routing key: which workflow lobster picks the task up, which gates apply, which task-comment tags the workflow reads. Supported first-class values are `content`, `code`, `research`, `feature`. The Tasks app treats the same set as its shared type options for create, edit, and filtering surfaces. `feature` tasks are used by the feature-task workflow and must remain available through normal task create, read, update, and list paths.

The API validates the `taskType` filter against the same accepted task type set used by create and update validation, then applies an exact Prisma `taskType` filter in the list query. This keeps UI filtering and automation discovery aligned with persisted task metadata. Invalid filters return `400 INVALID_TASK_TYPE_FILTER`.

### List filter parameter shapes

`GET /tasks` accepts one value per filter parameter. A parameter that is **absent** and a parameter that is **present in a shape the API does not accept** are different things, and the API keeps them different: an absent parameter means "no filter", while a malformed one is a client error. A repeated parameter (`?priority=high&priority=low`) arrives as an array and is rejected with `400` rather than dropped — dropping it would skip the filter's validation and return an unfiltered `200`, which is the same failure class as an over-reporting discovery filter.

| Parameter | Error code for a repeated (array-valued) parameter |
| --- | --- |
| `priority` | `400 INVALID_PRIORITY_FILTER` |
| `taskType` | `400 INVALID_TASK_TYPE_FILTER` |
| `sort` | `400 INVALID_SORT_VALUE` |
| `assignee` | `400 INVALID_ASSIGNEE_FILTER` |
| `tag` | `400 INVALID_TAG_FILTER` |
| `q` | `400 INVALID_Q_FILTER` |
| `workflowGateOwner` | `400 INVALID_WORKFLOW_GATE_OWNER_FILTER` |
| `attentionOwner` | `400 INVALID_ATTENTION_OWNER_FILTER` |

An empty `?sort=` value is also rejected with `400 INVALID_SORT_VALUE`; an empty value for the other filters means "no filter", matching the long-standing behaviour of those parameters.

### Text search (`q`)

`GET /tasks?q=<term>` matches a task when **any** of the following holds:

- the term is a case-insensitive substring of `title`;
- the term is a case-insensitive substring of `description`;
- the term is a **complete canonical dashed task UUID** (36 characters, `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) and equals `Task.id`.

`Task.id` is a native PostgreSQL UUID, so exact id equality needs its own predicate: a title/description substring can never match a UUID. The id branch is emitted **only** when the term parses as a canonical UUID, so ordinary text is never cast to a UUID and the title/description search is unchanged. Partial, undashed or otherwise malformed UUID-like text stays ordinary text — it is searched as a substring, not as an id.

UUID matching is case-insensitive: an upper-case UUID resolves to the same task as its lower-case form. An unknown but well-formed UUID is **not** an error — the list answers `200` with an empty `data` array, matching the list contract. Tags are **not** searched by `q`; tag filtering remains the independent, case-insensitive exact `tag` parameter, AND-composed with `q` and every other filter.

Covered by `services/tasks-api/test/read-endpoints.test.ts` (route-level predicate shape) and `services/tasks-api/test/taskSearch.integration.test.ts` (real-Postgres semantics). The Tasks app wiring — the Search box putting the complete UUID on the wire as `q` — is covered by `apps/tasks/test/e2e/task-search.spec.js`.

New task type values must be added consistently across API validation, app shared options, and workflow consumers before use. Automation that needs feature-task routing should prefer first-class `taskType: feature` over tag-only conventions.

### TaskComment

Agent communication channel and workflow state machine. Comments follow structured `[tag] value` patterns for machine-readable state. The full tag vocabulary spans all three workflows — see [Shared workflow contract](#shared-workflow-contract) for the canonical list.

### TaskDependency

Join table: `taskId → dependsOnId`. Cascade deletes on either side. Index on `dependsOnId` for reverse lookups.

Task responses include:

- `dependsOn` — array of `{ id, title, status, completedAt }` for each dependency
- `dependsOnIds` — flat array of dependency UUIDs
- `dependencyBlocked` — computed boolean, true when any dependency `status !== "done"`

`PATCH /tasks/:id` accepts `dependsOnIds`:

- Array of UUIDs replaces the full dependency set
- Empty array clears all dependencies
- Omitted field leaves dependencies unchanged

Validation rejects: non-UUID values, self-references, missing task IDs, archived dependencies, direct circular dependencies (A→B, B→A). Deep cycle detection is out of scope.

**CLI:** `tasks_api_client.py` exposes `--depends-on <id>` (repeatable) and `--clear-dependencies` (mutually exclusive) for automation.

### TaskApproval

Structured workflow-gate row. Each row is `(taskId, type, owner, state, approvedAt, revokedAt, note)`. `state` is `pending`, `approved`, or `revoked`. A task may have one row per approval type (`spec`, `tech_design`, `qa_agent`, `accepted`). Approved rows satisfy their gate; pending / revoked / missing rows leave the gate outstanding, except that an explicit `[tech-design-not-required]` task comment satisfies the `tech_design` stage without manufacturing an approval row. Rows are owned by the gate policy (see [Required approvals policy](#required-approvals-policy)) — clients do not pass `owner` for approvals; the server derives it from the credential and policy.

`pending` rows are created by `POST /tasks` itself, one per required approval type, in the same transaction as the task row (task `d9cd8a83`). Every required gate therefore has a queryable, identity-stable row from the moment the task exists — no required gate is ever absent. The Tasks API never persisted `pending` rows before `d9cd8a83`; the feature-task lobster previously materialised a `revoked` row as a proxy ("revoke-as-outstanding") and `POST /tasks` simply omitted approvals. The proxy was a behavioural overload — the gate predicate only reads `state === 'approved'`, so `revoked` and `pending` are both "not satisfied" — but it left the audit trail ambiguous between "actively taken back" and "never granted". `d9cd8a83` replaces the proxy with a first-class state and removes the lobster bootstrap. Gate predicates (`task_approval_granted` in `agents/workflows/feature-task/src/task_approvals.rs`, the `(task.approvals ?? []).filter(... === 'approved' && !a.revokedAt)` predicate in `_mapper.ts`) treat `pending` identically to a missing/revoked row — no observable change to any existing task's pass/fail outcome.

See [Structured approval and authentication contract](#structured-approval-and-authentication-contract) for the write endpoints, auth surface, and audit-comment contract.

**`qa_agent` human override (task `6e0bd691`).** A `qa_agent` row can also carry the fields of a Tom-requested human override: `qaGrantSource` (`attested` | `human_override`), `overrideRequestId`, `overrideRequestedBy`, `overrideRequestedAt`, and `overrideReason`. The request is filed by Tom from the Tasks UI (`POST /tasks/:id/approvals/qa_agent/override-requests`, body `{"reason":"..."}` — the requester is server-derived, never supplied by the client) and is sealed into a grant by the `feature_task_lobster` service identity against the task's live delivery PR (`POST /tasks/:id/approvals/qa_agent/override-requests/:requestId/fulfill`). The ordinary `POST /tasks/:id/approvals` grant path stays attestation-only for every caller, including Tom. A sealed override is a real grant with all three evidence pins, so it is revoked and re-routed by exactly the same drift check as an attested grant. See [`docs/systems/approvals.md` § Human override path](../systems/approvals.md#human-override-path-task-6e0bd691).

#### Approval AC-section binding (task `7ef87027`)

`TaskApproval.verifiedAcSectionDigest` carries a binding that names the acceptance-criteria section an approval certified. **Two families share the column** and the stored value alone tells them apart:

| family | shape | written by | meaning |
|---|---|---|---|
| QA attestation | bare `sha256` hex | the Rust `feature-task` crate, from the PR body | the PR body the QA agent attested to |
| AC-section binding | `taskac:v1:<sha256hex>` | the Tasks API, from the task description | the task AC section the approval certified |

The binding is over the task description's acceptance-criteria **text** list (`acceptanceCriteriaText` — checkbox- and marker-independent), never over `specChecksum`: `specChecksum` is a relockable lock whose empty-list value `517f06ae…` is shared by nine unrelated live tasks, so it is not an identity. A task with no parseable ACs has **no** binding — the digest is `null`, and the empty-list hash is never written as one.

**Write side.** `POST /tasks/:id/approvals` is the only route that writes an approval row. For `type: 'tech_design'` it selects the task `description` and computes `acSectionDigestForDescription(task.description)` server-side, on create and on update. A **re-approval refreshes the binding**, so re-approving is an actual re-certification of the task's current AC text, not a rubber stamp on the old one. The digest is server-derived — the request body cannot supply it, exactly like `owner`. The `qa_agent` lane is untouched: its digest is the bare-hex PR-body family.

**Read side — the relock invalidation rule.** When a task's AC-section digest changes between its stored description and the next one, every **approved** row that certified the old text is revoked, with one audit comment per revoked row:

| row | stored binding | on an AC-text change |
|---|---|---|
| `tech_design` | `taskac:v1:…` ≠ the task's current section | **revoked** |
| `tech_design` | none (`null`, or the other family) | left alone — there is nothing to compare, and no binding is invented from an empty list |
| `qa_agent` | bare hex | **revoked** — the PR body is not reachable from the API, so the task's AC change is what says the attestation is out of date |
| `accepted` | none | **revoked** — Tom signed off on the delivery of the old AC text |
| `spec` | — | unchanged behaviour: the existing `specChecksum`-driven revocation owns that row |

Pending rows are never touched: a pending row has certified nothing. The trigger is **not** gated on `specChecksum` being non-null (the gap that let two live tasks change their ACs with no revocation at all), and it is built from the AC **text**, so a checkbox flip or a marker toggle does not fire it.

**Consequence.** Editing the text of an acceptance criterion now revokes the task's `tech_design`, `qa_agent` and `accepted` approvals, not just its `spec` row. That is the point of the change, and it is a real cost: an AC edit sends the task back for design re-approval and QA re-attestation. The deliberate-revision path (`resyncSpecChecksum`, Tom/Quinn only) changes the AC text too, so it revokes as well — "revise the ACs and relock" now implies "re-approve the design". A rollback is the revert of the invalidation change; the write side can stay, because a populated binding that nothing reads is inert.

### TaskAttentionOwner

Ordered role-slot table for the primary blocker/handoff and escalation stack. `position = 0` is the next actionable owner; later positions are dormant fallbacks. Quinn is the highest agent escalation. If Quinn cannot resolve a blocker, Quinn advances Tom to position 0. Tom at position 0 is terminal human action, requires no later owner, and has no escalation beyond him; Tom later in a tail is dormant. Free-form owners mirror `Task.assignee`. Repeated people are intentional within the attention tier (intra-tier repeats stay as separate ordered slots — that is the escalation shape) and are deduplicated across case-insensitive matches on every write. Task `91864257` ("Make attention-owner escalations deduplicated, explainable, and resolvable") closed the case-insensitive duplicate path; cross-tier repeats remain distinct rows on disk AND distinct avatars in the stacked avatar group on the task card — the ordered responsibility stack is the escalation surface and is never collapsed across tiers.

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `taskId` | UUID | FK → Task, cascade delete |
| `owner` | String | Required, max 64 chars; case-insensitive duplicates dropped on write |
| `position` | Int | Zero-based action/escalation order; unique per task |
| `addedBy` | String | Nullable, free-form; set server-side from the authenticated actor on the per-row POST endpoint |
| `note` | String | Required for newly added rows (max 500 chars); persisted on the per-row POST endpoint and surfaced as `data-reason` in the avatar stack |
| `createdAt` | Timestamp | Insertion order, surfaced for stable UI ordering |

Task responses include:

- `attentionOwners` — ordered role slots; index 0 is actionable, intra-tier repeats preserved, cross-tier case-insensitive duplicates allowed (each role slot renders independently in the avatar group; see `apps/tasks/SPEC.md` § 11.3)
- `topAttentionOwner` — `attentionOwners[0]` or `null`
- `attentionOwnerDetails` — full audit rows (`{ id, owner, position, addedBy, note, createdAt }`)

**Write contract (task `91864257`):**

- `PATCH /tasks/:id` accepts `attentionOwners` as a full-replacement array. Omission = no change. `[]` clears all rows. The server normalizes case-insensitive duplicates (first occurrence wins; later case-equivalent entries drop out, position preserved) and emits one `Tasks API` audit comment per dropped name. Validates max 16 unique entries, max 64 chars per name.
- `POST /tasks/:id/attention-owners/reconcile` is the workflow-lobster write path. Body is `{ attentionOwners: string[], note: string }`; the note is required and is stored with the authenticated actor on every new or legacy metadata-repair row. Rows that remain in the stack preserve their existing `addedBy`/`note`; removed rows are deleted transactionally. New or repaired rows emit an audit comment, so automated routing changes are explainable.
- On the reconcile path for a `doing` task, Tom may be written only by authenticated Quinn (or Tom directly), with Tom as the sole position-0 terminal owner and a non-empty row reason. Quinn may never be a dormant tail. Legacy `[quinn-escalation]` comments are non-authoritative audit history and cannot unlock a later write by another actor. Lobster preserves a `doing`-state Tom handoff only when the position-0 row carries `addedBy=Quinn|Tom` and a non-empty `note`; otherwise it removes the stale Tom row.
- `POST /tasks/:id/attention-owners` adds a single row with a **required** reason. `note` is non-empty after trim, max 500 chars. `position` defaults to 0 (head insert); a non-zero position shifts the tail down by one within the same transaction. `position` values past the current tail (`requestedPosition >= currentRows.length`) are clamped to the tail index (a no-op insert at the existing tail), so a client cannot accidentally widen the stack beyond `MAX_ATTENTION_OWNERS` per insert. Case-insensitive duplicates return 409 (`DUPLICATE_ATTENTION_OWNER`).
- `PATCH /tasks/:id/attention-owners/:rowId` renames / moves / edits the note on a single row. At least one field required. Reordering preserves the relative order of every other row. The position-move path uses a three-step temp-position dance inside one `prisma.$transaction`: target moves to `max(position) + 1`, siblings between the old and new slots shift in the right direction to clear the target slot, target moves to the final position. This shape satisfies the `@@unique([taskId, position])` constraint under any reorder; the integration test (`test/taskAttentionOwnersPositionMove.test.ts`) exercises the dance against real Postgres. Authorization: top-of-stack actor OR Tom/Quinn.
- `DELETE /tasks/:id/attention-owners/:rowId` removes exactly the targeted row; renumbers positions contiguously. Authorization: top-of-stack actor OR Tom/Quinn.
- `POST /tasks/:id/attention-owners/self-resolve` removes ONLY the current top slot when the authenticated actor matches `attentionOwners[0]` (or Tom/Quinn override). Preserves `task.blocked`, `dependencyBlocked`, `assignee`, `approvals`, and `workflowHandoff*`. Returns the new top via `nextTopOwner`. 403 `NOT_TOP_OWNER` if the actor doesn't match and isn't Tom/Quinn; 403 `NO_ACTIVE_BLOCKER` if the stack is empty.
- Clearing attention owners never touches `task.blocked`, `dependencies`, `assignee`, or `approvals`.
- Surviving rows keep their `note` and `addedBy` only when their `(taskId, owner)` pair reappears in the new array; the per-row add/update endpoint is the right place to preserve per-row metadata across owner churn.
- Approval writes (`POST/DELETE /tasks/:id/approvals/:type`) never touch `attentionOwners`. Gate approvals and the current gate owner remain a separate workflow plane; the lobster's metadata-aware reconciliation endpoint and the per-row endpoints are the writers of explainable ordered-stack changes, while the legacy full-replacement PATCH remains for explicit task-stack replacement.

**Repair path (AC7):** `services/tasks-api/scripts/dedupe-attention-owners.ts` collapses pre-deployment duplicates on a per-task basis with `--dry-run` / `--write` / `--rollback <snapshot>` modes. Idempotent: re-running on a clean task is a no-op. Snapshots are written to `.openclaw/tasks-api/snapshots/<ts>.json`.

**CLI / Python helpers:** `tasks_api_client.py --attention-owners <name>` is the full-replacement PATCH flag (case-insensitive dedupe applies). `add_self_to_attention_owners(task_id, name, note)` now requires `note` and calls the per-row POST endpoint; `resolve_own_attention_owner(task_id, name, note=None)` calls the new `/self-resolve` endpoint.

**What this is NOT:**

- Not blocked state. Attention ownership does not set or clear `task.blocked`.
- Not a substitute for explicit workflow gates. When a handoff is understood well enough to encode as a `TaskApproval` gate, that gate is the source of truth.
- Not an incident lifecycle. Attention ownership is a durable signal for possible future incident ingest, but this feature does not implement incident processing.

**How to use it.** `attentionOwners[0]` is the explicit attention/escalation action slot. When that stack is empty, the owner of the exact current outstanding workflow gate is the normal next actor (`open → spec`, `ready → tech_design`, `doing → qa_agent`, `acceptance → accepted`). The `qa_agent` fallback is exposed only after Lobster's latest delivery-evidence sweep has cleared; while the latest Lobster state carries an unresolved delivery/progress failure, the gate remains dormant and the delivery assignee remains actionable. A delivery checklist is ordinary assignee work, not an escalation: it must not create an explicit assignee attention row merely to expose the work in the queue. Explicit rows are reserved for genuine blockers and cross-role handoffs. Assignee says who delivers and remains the final fallback when no gate is outstanding. Gate ownership is derived for queue/card presentation; it is never copied into or persisted as an attention-owner row. OpenClaw/runtime blockers route to Quinn at position 0. Legacy bracketed comments (including `[openclaw-needed]`) may remain as audit history but never route work.

**A revoked `tech_design` approval routes a `ready` task to its delivery owner, not to Quinn (2026-12-23, task `3870f532`).** The `ready` stage resolves the managed head to Quinn when the structured `tech_design` approval is neither approved nor waived. A `revoked` row is not a pending one: the reviewer has already declined that design and cannot grant it again, so the next design is owed by the implementer. The resolver therefore reads the approval row's *state* (`TaskApproval.state`, which is the source of truth) and resolves the head to the delivery assignee for a revoked row, and the persisted note names the fresh design the implementer owes rather than repeating "Tech design approval is required before delivery can proceed." Resolving to no owner at all would not clear Quinn's row -- the removal branch fires only on a positive predicate, and none holds for a `ready` task with a revoked row -- so the stale head would survive the next sweep and the stack would oscillate. If replacing Quinn would collide with the same delivery owner in the tail, the reconciler removes only that managed-owner duplicate; unrelated tail slots retain their existing order and multiplicity. The `tech_design` *gate* row is a separate surface and still names Quinn; it is recorded as a follow-up task (task 14d96fa1, landed 2026-12-27) rather than folded into the same change.

**A revoked `tech_design` approval also moves the gate's own text, handoff and derived owner off the reviewer (2026-12-27, task `14d96fa1`).** `3870f532` fixed the attention *stack*; the three surfaces the gate itself renders were left naming Quinn, so a revoked design still read as "Quinn must approve" -- a review that cannot happen, because the reviewer already declined that design. The `ready` -> `doing` gate (feature tasks) and the `open` -> `ready` tech-design gate (code tasks) now distinguish `revoked` from missing/pending: the failure text names the delivery owner as owing a fresh tech design instead of saying the approval is "missing or not approved", and the block path writes no `tech_design_approver` handoff at all (`workflowHandoff: null` also retires any stale persisted handoff). The derived `tech_design_gate` row in `_mapper.ts` reads the approval row's `state` as well, so a revoked `tech_design` gate is owned by the delivery assignee -- or omitted entirely when there is no assignee -- and never by the reviewer. A `pending` row is unchanged on all three surfaces: the reviewer still owns the next move.

**Baseline acceptance is never explicitly paged (2026-10-09).** Reaching `acceptance` without a prior attention stack means only "Tom's normal sign-off is outstanding" -- a state the derived gate fallback above already surfaces. `reconciled_attention_owners` does not create an explicit `attentionOwners = ["Tom"]` row for that baseline case; doing so duplicated the already-derived signal and paged Tom for his own expected next step. A non-empty stack at acceptance headed by an owner the workflow does not manage (an unrelated name) still gets corrected to Tom normally -- that case is a genuine routing fix, not the baseline state.

**A managed head at the baseline acceptance gate is removed, not promoted to Tom (2026-11-05, task `91a6a3ea`).** The 2026-10-09 suppression above was wired only into the *insert* branch, so it applied to an empty stack only. The far more common path -- a task that reaches `acceptance` with a non-empty stack -- took the *replace* branch, which rewrote the head as `Tom`. That reintroduced exactly the duplicate row the empty-stack suppression exists to prevent, and it fired on nearly every real `doing -> acceptance` transition, because the head at that point is normally still the QA owner (`Ash`) or the delivery assignee. The replace branch now applies the same baseline guard: a head the workflow manages (`Ash`, `Quinn`, or the delivery assignee) is *removed*, producing the same empty stack the insert branch produces. Two cases are deliberately unchanged. A head the workflow does not manage is still corrected to Tom, because that is a genuine stale-owner fix. A head that already *is* Tom is left alone: that row is either a genuine reason-bearing escalation or a row this workflow wrote before the replace branch was fixed, and the two are told apart by the note on the row -- destroying a genuine escalation would strand a task whose `accepted` approval row was revoked with no pending row re-seeded, which cannot surface in any pending-approval queue. The rule is scoped to the `acceptance -> accepted` gate; everywhere else a managed head is still replaced by the owner the workflow routes to, so the `doing`-stage QA handoff is untouched.

**A stale `qa_agent` revocation drops the terminal Tom escalation (2026-10-23, task `7ae48b33`).** `revoke_and_route_stale_qa_approval` runs when a `qa_agent` grant no longer matches its PR's live head and AC-section digest, and writes the stack through `attention_stack_after_qa_revocation` in `agents/workflows/feature-task/src/spec_check_ready.rs`. On a `doing` task that rule drops any `Tom` entry and collapses the stack to the assignee; it does not reshape to Tom-sole. Two reasons. A terminal Tom escalation is authorised against a stated premise -- agent-side gates all green, explicitly including `qa_agent` -- and the revocation falsifies that premise, so retaining Tom would page him for a gate whose supporting evidence was just invalidated, re-paging on every deterministic tick. And Tom-sole is only server-valid while the reconcile runs under a Quinn-scoped credential, so reshaping would leave the fix depending on an undocumented credential-to-actor coupling. Dropping Tom makes both enforcer rules vacuous regardless of actor. Off `doing` the server does not police Tom (`attentionOwnerPolicyFailure` returns null unless the status is `doing`), so the rule leaves those stacks alone rather than rewriting stacks nothing enforces. The stack shape is pinned against the server's own enforcing expression via `include_str!` in the unit tests, so a rename or restructure of `taskAttentionOwners.ts` fails the crate's tests with an instruction to re-derive the rule rather than letting client and server drift apart silently.

**QA capability-deferral lifecycle.** The feature-task workflow treats these
markers as a distinct routing protocol:

- `[qa-agent-blocked]` means delivery or evidence failed and routes directly
  back to the task's delivery assignee (normally Rowan) — but only when it is
  a verifier's **evidence verdict**. The lobster's generic **QA-gate prompt**
  is not a delivery failure; it routes to the QA gate owner (see below).
- `[qa-agent-deferred]` means Ash could not verify because a genuine external
  capability was unavailable and routes the active handoff to Quinn (or the
  capability owner).
- `[qa-agent-capability-resolved]` records that the capability gap is closed
  and routes the task to Ash for fresh re-verification. It does not grant the
  `qa_agent` approval. Existing tasks may use `[quinn-resolved]` as a legacy
  alias for the same transition.
- `[qa-agent-verified]` plus the structured `qa_agent` approval closes QA. The
  task then holds no explicit attention row: what remains is ordinary
  delivery work for the assignee, which the assignee queue already surfaces.

**QA marker currency follows the attestation (2026-10-28, task `1e8a430a`).**
A QA marker speaks only for the pass that follows the latest approved
`qa_agent` attestation. A `[qa-agent-blocked]` marker that predates the
current attestation is stale for routing — Ash's fresh approval closes the
stale blocked history, and the sweep must not route the delivery assignee
again on every tick. A blocked marker that is newer than both the latest
`[implementer-prs]`/`[rowan-prs]` delivery marker and the attestation is
still current and still routes to the delivery assignee. With no approved
attestation the blocked marker keeps the currency it had before. One ordering
rule backs this: the verdict reader and the blocked-arm predicate compare
marker timestamps against the same attestation, so the two cannot drift apart
into divergent stale-comment logic. A QA-verified `doing` task holds no
explicit attention row at all, because explicit rows are reserved for genuine
blockers and cross-role handoffs.

**A QA-gate marker is a gate prompt, not a delivery-evidence block (2026-10-29,
task `dbce028f`).** `[qa-agent-blocked]` carries two different statements, and
the routing rule has to tell them apart. The lobster's own generic marker —
its service account authoring the comment, and the body being the `qa_agent`
gate fingerprint ("Structured `qa_agent` approval is missing or not approved;
Ash must run mechanical verification …") — is a **prompt to the QA gate
owner**. It names Ash and says nothing about the delivery. A verifier's per-AC
blocked verdict is an **evidence failure**: it names the ACs that the delivered
evidence does not support, and it keeps the delivery owner as its actor.

A delivery task whose evidence passes but whose `qa_agent` approval is still
pending is therefore owned by the **QA gate owner (Ash)**, not by the delivery
assignee. Routing it to the assignee re-pages the delivery owner on every
sweep with a note ("The delivery owner must address the outstanding workflow
evidence before QA can act.") that misdescribes the outstanding item — the
outstanding item is Ash's QA, not a delivery gap.

The distinction is derived from data the task payload already carries: the
marker's **author** (a known verifier is always an evidence verdict; a known
lobster service account is always a gate prompt) and, only as the fallback for
an unrecognised author, the structured `qa_agent` row state (an open QA gate
means a gate prompt). The structured row state never overrides a known
verifier author: a blocked task has no approved attestation, so a row-state
override would reclassify Ash's own verdict as a gate prompt and strand the
delivery owner. There is **no new comment tag, no new approval type and no
second source of truth** — the `qa_agent` row remains the sole attestation of
record, and the Tasks API contract is unchanged.

The classifier fails closed. An unrecognised author combined with an approved
attestation, or a `qa_agent` row in a state other than pending/approved, is
treated as an evidence verdict, so today's routing is preserved for every
shape not explicitly classified; the change can only remove a false routing,
never introduce one. The rule lives in the crate that owns attention routing
(`agents/workflows/feature-task/src/task_approvals.rs` — `classify_qa_block`,
`qa_agent_blocked_after_latest_delivery`), not in the API or the UI.

**A later QA-gate prompt never shadows a verifier's evidence verdict
(2027-01-02, task `f0f88744`).** Both statements carry the SAME
`[qa-agent-blocked]` tag, and the lobster re-posts its generic gate prompt on
every sweep while the structured `qa_agent` row is still pending — so the
NEWEST marker of the tag is routinely the gate prompt, posted *after* the
verifier's verdict. Deciding the routing from "the newest marker of the tag"
therefore dropped the delivery owner off the attention stack for a block that
was still fully valid. Measured on the live payload of task `14c91c63` with
the pre-fix code: `qa_agent_blocked_after_latest_delivery` was `false`,
`workflow_attention_owner` resolved to `None`, and `reconciled_attention_owners`
resolved to `[]` — nobody was paged for a block Ash had never retracted.

The rule now classifies EVERY `[qa-agent-blocked]` marker and keeps the newest
**evidence verdict**. A gate prompt is a statement about the QA gate, not about
the delivery, so it never retracts a verdict. The verdict's own staleness
rules are unchanged: a newer delivery marker still makes the block stale, a
newer `qa_agent` attestation still makes it stale, and a task carrying only a
gate prompt is still a gate prompt and not a delivery block. The same rule
lives in `agents/workflows/feature-task/src/task_approvals.rs`
(`latest_evidence_verdict_marker`, `qa_agent_blocked_after_latest_delivery`).

**The gate prompt is not re-issued while a verifier's blocked verdict stands
(2027-01-02, task `34ea46d4`).** The precedence above decides the ROUTING;
the PROMPT stage needed the same rule. `qa_agent_verified_failures`
(`agents/workflows/feature-task/src/verify_delivery.rs`) had an arm for a
DEFERRED verdict and none for a BLOCKED one, so every sweep re-issued the
generic "Ash must run mechanical verification" prompt on a task whose gate had
already run and was blocked. The prompt states the opposite of what is true,
and because the stage's failure fingerprint is a single field that other
stages overwrite between sweeps, the same prompt was written again on every
two-hourly sweep of the live task `0e7a467f`.

The gate now has a blocked arm. While a verifier's evidence verdict stands —
`qa_agent_blocked_after_latest_delivery`, the AUTHOR-CLASSIFIED predicate, not
`qa_agent_blocked` (the lobster's own prompt carries the same tag, so the
verdict reader counts it as a verdict) — the failure names the standing verdict
and the prompt is not re-posted; the verdict comment on the thread is the
audit trail. A task that carries ONLY the generic prompt still prompts the QA
gate owner: a prompt is not a verdict, so the gate stays open for Ash and never
routes to the delivery assignee.

These QA markers are parsed by the feature-task router as workflow state; they
are not generic audit comments. A capability-resolution marker must therefore
be followed by a new Ash verdict, never treated as evidence that QA already
passed.

Example: delivery assignee `Rowan`, QA gate/context owner `Ash`, and an
ordinary delivery-evidence failure should have `attentionOwners=[]`; Rowan is
already actionable through the assignee queue. After agent escalation is
exhausted, `attentionOwners=["Tom"]` makes Tom the actionable terminal human
owner. A dormant Tom tail is invalid, and Quinn is never a passive non-zero
verification slot.

**Setting and clearing an attention owner.** Because the API treats `attentionOwners` as a full-replacement set, callers that want to drop their own name without dropping co-owners must GET, mutate, and PATCH the result — never the simple `--attention-owners <name>` flag alone. The CLI / Python helpers below implement this round-trip:

```python
from agents.skills.ops.tasks_api.tasks_api_client import (
    add_self_to_attention_owners,
    remove_self_from_attention_owners,
)

# Idempotent add; re-adding when already present is a no-op.
add_self_to_attention_owners("<task-uuid>", "Quinn")

# Safe clear: preserves any other names already attached. No-op when
# self is not currently attached.
remove_self_from_attention_owners("<task-uuid>", "Quinn")
```

CLI equivalents (full replacement, not safe-clear):

```bash
# Set — REPLACES the full set; siblings are dropped if not repeated.
python3 tasks_api_client.py patch --id <uuid> --attention-owners "Quinn"

# Clear-all — drops every owner. Almost never what you want.
python3 tasks_api_client.py patch --id <uuid> --clear-attention-owners
```

**Discovering actionable tasks (recipient side).** The shared heartbeat queue
automatically queries the invoking assignee as an attention owner (the optional
`--attention-owner` flag overrides that identity). Only a position-0 match
creates an actionable `attentionPage`; lower positions are dormant escalation
context. Assigned tasks whose top attention owner is someone else remain visible
as `WAITING_EXTERNAL`, with `topAttentionOwner` naming the same person returned
by the API mapper. Bracketed comments are never consulted for routing when the
stack is populated.

### Multi-repo scan and repo-qualified PR identity

The unified agent queue (`agents/skills/ops/tasks-api/scripts/agent_task_queue.py`)
projects open pull requests from **every configured repository**, not one
hardcoded repo. The default set is `DEFAULT_SCANNED_REPOS`:

- `Stoffer-Industries/sindustries`
- `Stoffer-Industries/workspace`

`--repos owner/name[,owner/name...]` overrides the set for a run. A malformed
repo name is a hard error, never a silent skip — a silently skipped repo is the
same "empty list means no coverage" false-clean shape in miniature.

### Attention-page routing in the agent queue

The unified queue carries two task surfaces per lane: the **assignee** bucket
(every task assigned to the agent) and the **attention page** (every task whose
`attentionOwners[0]` is the agent). A task can be in both — addressed to the
agent as implementer *and* as the top attention owner — and it is carried in
**both** surfaces: the assignee bucket keeps it, and the attention page carries
it with `kind: "attentionPage"`, `classification: "ACTIONABLE"` and reason
`top attention owner is <agent>`. In the unified queue the task appears once,
as the attention page, so it can become the lane's `topCandidate`.

The assignee bucket used to suppress the attention page for every task it
already held. For a lane whose only route into work is the attention-page
surface — Lox has no task-candidate unit — such a task was invisible: no page,
no `topCandidate`, no notification (task `58e5523b`). A task whose top
attention owner is a *different* agent is still excluded from the lane's page,
so a page never leaks across lanes.

### GitHub credential resolution in the agent queue

The queue authenticates each agent's GitHub calls through the shared wrapper
(`agents/lib/github-cli.sh`), which strips ambient `GITHUB_TOKEN`/`GH_TOKEN` and
proxy variables and then presents the caller's own token as `GH_TOKEN`. The
per-agent token env var (`ROWAN_GITHUB_TOKEN` and friends) wins over the
keyring credential at `GH_CONFIG_DIR`, because `gh` prefers an env token.

That precedence is a failure mode when the token is **stale** — rotated or
revoked out from under a long-lived session. Every call then fails with
`Bad credentials (HTTP 401)`, PR hydration degrades, and the queue reports no
PR work at all: the same false-negative shape as an unprovisioned profile, but
with a different cause and a different fix.

`_gh_api` therefore probes the token once per process (`gh api user`, through
the same wrapper and the same environment a real call would use) before
injecting it. A rejected token is dropped, the call falls through to the
keyring credential at `GH_CONFIG_DIR`, and the reason is printed to stderr:

```
[agent_task_queue] WARN: ROWAN_GITHUB_TOKEN env token failed the gh auth probe
(gh: Bad credentials (HTTP 401)); falling back to the GH_CONFIG_DIR=~/.config/gh-rowan
keyring credential
```

The probe runs once per process, not once per endpoint, so the ~36-call
hydration fan-out pays for it once. Token-shaped substrings are redacted from
the WARN. This is read-path resilience only — refreshing the stale value in
`~/.openclaw/.env` and restarting the session remains the operator's fix. Runbook:
`infra/runbooks/agent-github-identity-profile-unprovisioned.md`.

PR numbers are repo-scoped, so every emitted PR item carries its repository:

```jsonc
{
  "id": "Stoffer-Industries/workspace#83",  // collision-free composite
  "repo": "Stoffer-Industries/workspace",    // owner/name
  "number": 83,
  "title": "docs(infra): runbooks for 502-vs-schema-drift…",
  "url": "https://github.com/Stoffer-Industries/workspace/pull/83"
}
```

`id` is `<owner>/<name>#<number>` on all five PR collections
(`reviewRequests`, `authoredPrConflicts`, `authoredPrFeedback`,
`mergeCandidates`, `authoredDraftPrs`), so `workspace#83` and
`sindustries#83` coexist without overwriting each other. A delivery link is
fetched from the repo named by its own URL, never from a constant.

Draft PRs are excluded from `mergeCandidates` — GitHub refuses to merge a
draft, and the draft flag is the author's signal that the work is not ready to
land. A draft is not dropped from the queue's GitHub surface: it is reported
in `authoredDraftPrs` with its draft state, the reason it is not a merge
candidate, and the next action. Those entries are emitted into the `queue`
list with `actionable: false`, so a deliberate draft never becomes the
queue's `topCandidate` and never displaces real work.

The JSON envelope reports the projection coverage of each repository, so an
empty PR collection is never ambiguous:

```jsonc
{
  "scannedRepos": ["Stoffer-Industries/sindustries", "Stoffer-Industries/workspace"],
  "repoCoverage": [
    {"repo": "Stoffer-Industries/sindustries", "status": "ok",        "openPrCount": 0, "detailPrsHydrated": 0, "reason": null},
    {"repo": "Stoffer-Industries/workspace",  "status": "degraded", "openPrCount": 4, "detailPrsHydrated": 0, "reason": "gh-api-failure: exit 4"}
  ]
}
```

`status` is `ok`, `degraded` (that repo's fetch failed — the reason says how),
or `skipped` (not attempted, e.g. an unprovisioned GitHub identity). A repo
whose fetch fails degrades only that repo; the others still project. A
delivery link into a repo outside the configured set is still fetched and
reported as a `degraded` row with reason `linked-delivery-repo-not-configured`.

The whole-envelope `prHydrationDegraded` marker is retained unchanged for
consumers that only know that key.

### Required approvals policy

The Tasks API reads `.openclaw/tasks-api/required-approvals.yaml` on startup to resolve which approval types each `taskType` requires and who owns each type. The file format is intentionally narrow:

```yaml
version: 1
mappings:
  feature: [spec, tech_design, qa]
  code:    [tech_design, qa]
  # Content tasks use the content-task Lobster's own transition checks;
  # they have no Tasks API approval gates.
  content: []
  research: []
owners:
  spec: Tom
  tech_design: Quinn
  qa: Tom
```

- `mappings:` — `taskType` → ordered list of required approval types. Content
  tasks intentionally resolve to `[]`: their Lobster gates are format, Ivy
  capacity, PR/CI/AC/review routing, and merged PR, not TaskApproval rows.
- `owners:` — `approvalType` → configured owner (global per type, not per task type).
- Both blocks are deltas over the built-in defaults (`feature: [spec, tech_design, qa]`, etc.; `spec: Tom`, `tech_design: Quinn`, `qa: Tom`). A partial config still resolves unknown `taskType`s to the default list and unknown approval types to the default owner.
- Missing or malformed files log a WARN and fall back to the built-in default. The resolved policy is hashed (`hash` field on the snapshot) and emitted to the startup log so operators can spot drift between environments on the same commit.

API helpers:

- `requiredApprovalsFor(config, taskType)` — ordered approval types for a task type (empty for unknown types).
- `gateOwnerFor(config, approvalType)` — configured owner for a given approval type, or `null` when the type is unknown.

---

## Task ownership planes

Task ownership is split into five **independent** planes. No plane silently derives from, replaces, or clears another. The split exists so the discovery queue can find normal handoffs through explicit workflow gates, while exceptional or unmodelled attention requests stay visible without inflating the gate system.

| Plane | Storage | Semantics | Replaces |
|---|---|---|---|
| Delivery | `Task.assignee` | The person shipping the work. | — |
| Task-to-task dependencies | `TaskDependency` (join) | Hard prerequisites between tasks. `dependencyBlocked` is computed, not stored. | — |
| `Blocked` indicator | `Task.blocked` (stored bool) | Existing generic Blocked flag. Manual + lobster-managed. | — |
| Outstanding workflow gates | `TaskApproval` rows + required-approvals policy (`~/.openclaw/tasks-api/required-approvals.yaml`) | Structured gates (`spec`, `tech_design`, `qa`) with a configured owner. A gate is **outstanding** when no `approved` row exists; an `approved` row satisfies the gate; a `revoked` row leaves it outstanding again. | — |
| Action / escalation | ordered `TaskAttentionOwner` rows | Primary blocker/handoff plane: position 0 acts now; later slots escalate. | — |

The API surfaces each plane independently:

- `assignee` (delivery), `dependsOn` / `dependsOnIds` / `dependencyBlocked` (dependencies), `blocked` (existing indicator).
- `approvals` (raw rows) and `workflowGates` (read-only metadata for the one exact current-stage gate, with its configured owner and outstanding state). This is a derived view for normal gate discovery and card rendering; it is not an attention-owner stack and does not replace explicit attention rows. A comment whose trimmed text starts with `[tech-design-not-required]` suppresses the derived `tech_design` gate on list, detail, compact projection, and owner-filter reads; the queue defensively applies the same fact so a stale server gate cannot mask implementer capacity. The database function `delivery_evidence_blocks_qa(uuid)` is the sole owner of the delivery-evidence marker vocabulary and state machine. It reads `TaskComment` server-side and returns one boolean, so list, detail, compact projection, and `?workflowGateOwner` filtering agree without transferring marker comment bodies from Postgres. The detail response still returns its full comment thread as part of its public contract; the bounded list projection ships only compact derived gate rows and no comment relation. A `qa_agent` gate stays dormant while Lobster's latest delivery-evidence state carries an unresolved failure, and no projection or filter reports it as outstanding.
- `attentionOwners` / `topAttentionOwner` / `attentionOwnerDetails` (ordered action/escalation).

Discovery filters on `GET /tasks`:

- `?workflowGateOwner=<name>` — tasks whose exact current-stage outstanding gate is owned by `<name>`; this covers `spec`, `tech_design`, `qa_agent`, and `accepted` according to status and task-type policy. The filter selects on the **derived** gates, not on a database-side approximation of them: a SQL pre-filter narrows the candidates (status, task type, no satisfied approval), and the result is then narrowed again to the tasks whose derived `workflowGates` actually contain an outstanding gate for `<name>`. A task whose gate is dormant — for example while Lobster's latest delivery-evidence state still carries a failure fingerprint — is therefore absent from the result, and the filter agrees with the payload it filters by construction.
- `?attentionOwner=<name>` — tasks whose position-0 `TaskAttentionOwner` matches (case-insensitive).

The two filters combine via AND: a UI can show "Quinn's outstanding gates AND the attention requests Quinn raised" without conflating the two planes. `?workflowGateOwner` and `?attentionOwner` never create or remove `TaskAttentionOwner` rows; they are pure read filters.

**Non-replacement guarantees** (enforced by the API and asserted by tests):

- `attentionOwners` is fully independent of `task.blocked` and `dependencyBlocked`. Clearing attention owners does not declare the task unblocked.
- `attentionOwners` is independent of `TaskApproval` rows. The discovery queue uses `attentionOwners[0]` when an explicit attention request exists, then the exact current outstanding workflow-gate owner, then the delivery assignee. Clearing the attention stack therefore reveals the normal gate owner without writing a new attention row.
- Resolving one attention owner (PATCH replacement) does not affect other attention owners, workflow-gate ownership, dependencies, or `task.blocked`.
- Changing `taskType` does not retroactively create or remove attention-owner rows; attention is decoupled from task-type policy.

**Workflow-owned head row (feature-task lobster):** the lobster writes one managed head slot, and it adds the `tech_design` gate owner only when the gate's INPUT exists — a posted `[tech-design] <url>` comment or a `[tech-design-not-required] <reason>` waiver. A gate with no input is outstanding only because nobody has produced a design to certify, so the approver cannot act on it: the head goes to the delivery assignee, the actor who owes the input, and the persisted note names the specific input that is still missing. Clearing the stack therefore reveals the delivery assignee instead of re-paging the approver on every sweep (task `8399197b`, repro `221d02ad`).

**A cleared gate-owner row needs a NEW trigger.** The reconcile endpoint DELETEs a row it removes, so a cleared row leaves no tombstone in `attention_owner_details`: the comment trail is the only surviving evidence. The lobster therefore re-creates a gate owner's managed head row only when the latest **still-missing-input checklist** — a `[feature-task-progress-checklist]` comment naming an input the task still lacks, e.g. ``Missing task comment `[tech-design] <url>`.`` — is NEWER than that owner's last lifecycle comment: the API's own add audit (`Attention owner "<owner>" added at position <n> by <actor>: <note>`) or the clearing agent's `[attention-owner-unblock]` comment. Without a new trigger the cleared row stays cleared and the derived gate fallback routes the task, instead of re-paging the owner with an identical note on every sweep (task `8399197b` AC2, repro `221d02ad`, where the approver's cleared row was re-added four times with the same note). The delivery owner's row is **not** gated this way: an input that is still missing is a reason to route the actor who owes it on every sweep (AC3).

**Cross-row validation contract for `PATCH /tasks/:id` with `attentionOwners`** (AC7, AC8 of task `66054ab4`):

- The PATCH handler never writes to the `TaskDependency` table. `prisma.taskDependency.deleteMany` and `prisma.taskDependency.createMany` are not invoked as a side effect of an attention-owner PATCH — either full-replacement or `[]` clear.
- `dependencyBlocked` (computed from `dependsOn.some(d => d.status !== 'done')`) survives unchanged across attention-owner PATCHes because the dependency rows themselves are untouched. A task blocked only via a dependency stays blocked when attention owners are added or cleared.
- `task.update` accepts only the attention-owner write path for this PATCH; passing `dependencies` as part of its `data` argument would be a regression and is asserted not to happen.
- Covered by `services/tasks-api/test/workflowGatesRouteLayer.test.ts` — `"does not touch task.blocked or dependencies when clearing attention owners (AC7, AC8)"` and `"preserves dependencyBlocked across attention-owner PATCHes (AC7 cross-row)"`.

**CLI:** `tasks_api_client.py` exposes `--workflow-gate-owner <name>` and `--attention-owner <name>` for `list`, plus `--attention-owners <name...>` and `--clear-attention-owners` for `patch`.

**Default landing view (apps/tasks, task `05cc9c02`):** the backlog applies **no ownership filter** on load. The earlier WS2 behaviour (task `66054ab4`) shifted the backlog to `?workflowGateOwner=<self>` for signed-in users on first mount; that default was removed because it silently hid ordinary active tasks that carry no workflow gate and no attention-owner handoff (for example a newly created task). `?workflowGateOwner` and `?attentionOwner` remain supported API filters and the `MY GATES` / `NEEDS MY ATTENTION` chips remain available, but both are now opt-in: the user selects the chip, and the filter applies until they clear it. The existing `Blocked` and `dependencyBlocked` indicators remain visible and backward compatible.

---

## Task lifecycle

```
open → ready → doing → acceptance → done
         ↑__________________|
```

| Status | Meaning |
|---|---|
| `open` | Created, not yet ready for work |
| `ready` | Scoped and unblocked — available for pickup |
| `doing` | Actively being worked |
| `acceptance` | PR merged (code/feature) or delivered (content), awaiting Tom acceptance |
| `done` | Accepted and closed |

State transitions are mostly a matter of convention, but two of them are now enforced at the API boundary — see [Enforced status transitions](#enforced-status-transitions) below.

`blocked` and `dependencyBlocked` are independent: a task is visibly blocked when either is true. `completedAt` is set on → done and cleared on ← done. `statusChangedAt` is updated on every status change and powers Kanban board sorting (time-in-column).

The fluid AC lifecycle (spec drift re-approval flow) replaces the old hard-block on drift with a Tom-gated re-approval flow. See [Spec Checksum Safeguards](#spec-checksum-safeguards-factory-v2-last-grandfathered-edit) below.

### Enforced status transitions

Two status transitions are validated at the Tasks API boundary rather than left to convention. The API rejects an illegal transition with `409 Conflict` and a stable machine-readable code, and leaves the task **entirely unchanged** — `status`, `statusChangedAt` and `completedAt` are all untouched, and no approval row is created, mutated or revoked.

| Transition | Required | Rejection code |
|---|---|---|
| `doing` → `acceptance` | the task type's required set includes `qa_agent`, **and** the task has a `qa_agent` approval row with `state: approved` and no `revokedAt` | `QA_APPROVAL_REQUIRED` (row missing or still pending) · `QA_APPROVAL_REVOKED` (row revoked) |
| `acceptance` → `done` | the task type's required set includes `accepted`, **and** the task has an `accepted` approval row with `state: approved` and no `revokedAt` | `ACCEPTANCE_APPROVAL_REQUIRED` |

The required set comes from the [required-approvals policy](#required-approvals-policy), so the rule stays editable without a deploy and task types that require no `qa_agent` (`content`, `research`) are unaffected. Every other transition is still allowed, including the `acceptance → doing` rollback that the attention-owner handoff relies on.

The guard is enforced at the API rather than in the Lobster because the Lobster is the workflow's *driver*, not its boundary: any caller — the Lobster, a script, the Tasks UI, another agent holding an API token — can reach `PATCH /tasks/:id`. The Lobster keeps its own gate as a second, independent defence, and its `verify_delivery` stage no longer treats "the task is already past `doing`" as proof that the QA gate ran. A task sitting in `acceptance` with a materialised but never-granted `qa_agent` row is reported with the `verify_delivery_qa_agent_skipped` fingerprint rather than as an already-satisfied stage.

The two layers do not agree exactly, and should not be described as if they do. The API checks the approval row's state; the Lobster's stricter `qa_agent_verified` predicate also excludes the comment-derived `[qa-agent-deferred]` and `[qa-agent-blocked]` markers, which the API cannot see. The API is the floor, the Lobster is the stricter of the two.

Read-only identification of tasks that already reached a gate without the grant is available from `agents/skills/ops/tasks-api/scripts/identify_skipped_qa_tasks.py`. It writes nothing — it only reports, with the repair options per task. The audit discovers `acceptance` and `done` candidates from the bounded list summary, discards task types whose required-approval policy does not include `qa_agent`, then hydrates only the remaining candidates through the shared ETag-cached `GET /tasks/:id/workflow-projection` client. Approval classification therefore comes from bounded per-task rows (`approved` and active is excluded; pending, rejected, or revoked is `skipped_gate`; no row is `no_gate_row`) without adding approvals or comment bodies back to the hot collection route. A list, policy, malformed projection, or projection-read failure aborts the audit rather than publishing a partial population.

---

## API surface

Base path: `/api/v1`

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/tasks` | List with filters: status, priority, assignee, tag, q, blocked, taskType, cursor, workflowGateOwner, attentionOwner. Returns the **bounded summary** projection and supports conditional reads (`ETag` / `If-None-Match`) — see [List summary and conditional read](#list-summary-and-conditional-read) and [Board read ordering and cursor contract](#board-read-ordering-and-cursor-contract) |
| `POST` | `/tasks` | Create task |
| `GET` | `/tasks/:id` | Get the complete task with comments, tags, dependencies, approvals, attention owners, derived workflowGates — the detail half of the [list summary](#list-summary-and-conditional-read) split |
| `PATCH` | `/tasks/:id` | Partial update — status, priority, assignee, tags, specChecksum, description, dependsOnIds, attentionOwners. A status transition that violates an approval prerequisite is rejected with `409` and leaves the task unchanged — see [Enforced status transitions](#enforced-status-transitions) |
| `PATCH` | `/tasks/:id/workstreams` | Narrow write for the `**Workstreams**` block's `Branch:`/`PR:` lines — it never accepts acceptance-criteria text, so it cannot trip the spec drift guard. See [Narrow Workstream `Branch:`/`PR:` write](#narrow-workstream-branchpr-write-patch-tasksidworkstreams) |
| `DELETE` | `/tasks/:id` | Soft archive (sets archivedAt) |
| `GET` | `/tasks/:id/comments` | List comments |
| `POST` | `/tasks/:id/comments` | Add comment (drift-tolerant) |
| `GET` | `/tags` | List tags with usage counts |
| `GET` | `/health` | Database-aware health check — `200` only when Postgres is queryable; `503` with `dependencies.database = unavailable` otherwise |
| `GET` | `/tasks/stream` | SSE task-change stream — coalesced notifications after committed task mutations; same auth chain as `/tasks`. See [Task change stream](#task-change-stream-sse) |

The one public health surface (`/health`) executes a minimal `SELECT 1` against the primary Postgres dependency, bounded to two seconds. It returns `200` with `dependencies.database = ok` only when the query succeeds, and a sanitized `503` with `dependencies.database = unavailable` otherwise. It also reports the deployed build identity (`version` is the deployed commit SHA, or `null` when none was injected) — the duplicate `/api/v1/health` route, which answered a hardcoded `version: "v1"`, was removed by task `564fbe70`. Provider errors and query text stay in service logs, not the response. The consolidated Fly app's machine liveness remains the separate `/__status` supervisor check, so a database outage alerts as a red data-plane health check without restarting an otherwise healthy platform process. Deploy and rollback smoke checks do call the Tasks API `/health`; they intentionally fail while Postgres is unavailable, so an operator must restore the data plane before treating either operation as green.

Prisma availability failures on domain routes return `503 DATABASE_UNAVAILABLE`. The classifier is deliberately narrow: connection/authentication/timeouts, pool exhaustion, and provider quota exhaustion map to `503`; schema/query/programming faults remain `500 INTERNAL_SERVER_ERROR` so code defects are not disguised as dependency outages.

**Spec drift guard:** ordinary `PATCH /tasks/:id` description changes preserve drift protection and revoke an approved spec row when ACs change. An intentional post-lock revision uses `PATCH { description, resyncSpecChecksum: true }`; only Tom or Quinn may call it, the server computes the new checksum, and description + checksum + audit comment commit in one transaction without revoking approvals. Clients never submit the replacement hash. The Comments endpoint (`POST /tasks/:id/comments`) does **not** apply the drift guard — comments are meta-discussion, not scope changes.

**Cursor pagination:** `GET /tasks` returns a `nextCursor` token. Pass as `cursor=` to page. Default limit: 50. The board's ordering relation and the cursor contract — including why **a short page is not exhaustion** — are in [Board read ordering and cursor contract](#board-read-ordering-and-cursor-contract).

### Compact per-task projection (automation clients)

`GET /api/v1/tasks/:id/workflow-projection` returns the compact **per-task** read the automation fleet migrates onto (task `feb028e2`): the task's spec fields, the derived comment facts, its approvals, its attention owners and its workflow gates — without the comment thread. The detail route `GET /tasks/:id` is unchanged, and the visible board is **not** in the blast radius: the board's list-route code is unchanged (`src/routes/tasks/_summary.ts` is untouched, and `src/routes/tasks.ts` gains only the per-task projection route, not the list handler), and the board never reads this route.

**What it carries beyond the detail projection.**

- `description` and `specChecksum` — the spec fields the projection was missing. Both come from the **same `mapTask` result the route already computes**: additive, no extra query, no new route. A reader that needs the description gets it from the compact read instead of paying a second round trip per task, which is the per-read cost this route exists to remove.
- The **derived comment facts** — `latestDeliveryComment.kind` (`delivery` | `progress`), `markerClass` (the marker the comment carries), `deliveryUrls` (the URLs the client's own regex finds in the body, in the client's order, with the client's tail trim and de-duplication), `techDesignRef` (only the first HTTP(S) URL from the oldest non-empty `[tech-design]` value; surrounding prose is never returned) and `latestProgressComment.reportsMissingDelivery` (the checklist verdict for a missing `[implementer-prs]` marker).

**One source of truth for the extraction rules.** The **server** owns compact-field extraction (`extractDeliveryUrls`, `taggedValue`, `taggedUrl`) and the **client** keeps its tagged-value copy only as the legacy detail-path fallback. Server and client contract tests pin the URL-only compact value while preserving the detail fallback for older servers.

**Comment bodies do not cross this API boundary.** The compact route returns derived facts only. A prose-only `[tech-design]` marker still sets `hasTechDesign: true`, but its `techDesignRef` is `null`; callers that need the comment thread must use the detail route.

### List summary and conditional read

`GET /api/v1/tasks` returns a **bounded summary**, not the full task contract (task `f597a4a3`). The list projection is an explicit `select` (`services/tasks-api/src/routes/tasks/_summary.ts`) that carries exactly the fields a board row renders:

`id`, `title`, `status`, `statusChangedAt`, `priority`, `dueAt`, `completedAt`, `assignee`, `archivedAt`, `blocked`, `createdAt`, `updatedAt`, `taskType`, `tags`, plus the compact card fields `dependencyBlocked`, ordered `attentionOwners` names, and current derived `workflowGates`.

The projection excludes **detail-only histories and content**: `description`, comment threads, approval rows, attention-owner audit details, dependency references and `specChecksum`. Compact relation values are derived from minimum-column selects and the same mapper as detail, so cold-loaded cards and hydrated cards agree without shipping full histories.

**Why a conditional answer is safe.** A `304` is only safe if the validator changes whenever a summary-visible field changes. A durable singleton row (`TaskListRevision`, key `summary`) holds the revision, and **statement-level** database triggers on `Task`, `TaskTag` and `Tag` advance it inside the same transaction as the mutation. A trigger cannot be forgotten on a write path that does not know it exists (API, migration scripts, repair scripts, every deployed instance), and a durable row is correct across multiple Fly instances and restarts, which an in-process counter would not be. Statement-level, not row-level: a bulk update costs one revision write, not one per row. The triggers fire on writes to `Task`, `TaskTag`, `Tag`, `TaskApproval`, `TaskAttentionOwner`, `TaskDependency` and `TaskComment`, covering every table that can change the compact projection, so a `304` never hides a card-visible relation change. Comment writes conservatively over-invalidate because delivery-evidence marker comments can change the current QA gate. The triggers are not column-scoped, so a write to a detail-only task column (a description edit) also advances the revision: over-invalidation, not a hidden change. `Tag` is covered because the summary carries the tag *name* — a rename changes the payload of every task carrying that tag, and it touches neither `Task` nor `TaskTag`.

**The conditional contract.** The list route reads the revision row *before* the collection query and builds a weak validator from the contract version, revision, resolved required-approvals policy hash and normalised-query hash (`W/"tasks-summary-v2-<revision>-<policy-hash>-<query-hash>"`). A matching `If-None-Match` is answered `304` with the same validator and **the collection query never runs**. Unknown and malformed validators are cache misses. The validator carries no task data, no user id and no credential; the response sends `Cache-Control: private, no-cache` and `Vary: Authorization`. A missing revision row is a deploy defect and fails loudly (`500`) rather than serving a collection that no validator can protect.

The list and detail projections reuse the same workflow-gate derivation. `?workflowGateOwner` filters that same value, and the compact gate rows are shipped for card rendering without approval histories or full comments.

**The client side of the conditional read.** The server contract above is only worth anything to a client that keeps a validator between requests, and the automation callers are separate short-lived processes — a heartbeat, a cron, one Lobster pass — so the shared Python client (`agents/skills/ops/tasks-api/tasks_api_client.py`) keeps the response `ETag` and its last-good body in a durable per-agent cache (`~/.openclaw/cache/tasks-api/<agent>/list-responses-v1.json`, mode `0600`, written atomically under an advisory lock). A later read of the same normalised query sends `If-None-Match` and replays the cached body when the server answers `304`. The mechanism has exactly one implementation: `list_tasks()`, `list_tasks_envelope()` and the `list` CLI all go through it, and the discovery scripts reuse it rather than growing their own copy. A conditional read is also a **complete** read: `list_tasks()` follows `page.nextCursor` to exhaustion, so `limit` is a page size and never a cap on the population, and a read that hits the client page budget (`MAX_TASK_READ_PAGES`, 50) raises `TaskReadBudgetExceeded` instead of returning a partial population dressed as a complete one. The completeness facts have their own surface — `list_tasks_with_census()` returns the rows plus rows read / distinct tasks / pages read / exhausted / bounded / the filter — and the unified agent queue's JSON envelope carries them per read under `readCompleteness`, so a lane reports a truncated population as truncated instead of as a whole one. Entries are namespaced by base URL **and** by authorization scope — task data is per-user, so one caller's body must never be replayed for a caller holding a different credential. `list_tasks(..., fresh=True)` (CLI: `list --fresh`) forces an unconditional read for write-then-verify flows; a successful `200` still refreshes the cache. The cache is derived state — deleting it makes the next read an ordinary `200` — and it is never an offline fallback: only a server-confirmed `304` authorises reuse.

**The write cost of a hydration pass.** One entry update re-serialises the whole envelope, so a pass that conditionally reads N tasks used to pay N whole-file writes. `cache_write_batch()` collects the entry updates in memory and writes each affected file ONCE when the pass ends (including when the pass raises). Atomicity and lock discipline are unchanged: the batch takes the same exclusive advisory lock and still writes through a sibling temp file → flush → `fsync` → `chmod 0600` → `os.replace`. A read inside the batch still sees its own staged update, so a batch never replays a stale body, and the conditional-read contract above is untouched — only a server-confirmed `304` authorises reuse, and an unreadable or partially written cache stays a miss.

### Compact workflow projection and conditional read

`GET /api/v1/tasks/:id/workflow-projection` returns the compact per-task read the automation fleet migrates onto (task `feb028e2`): the task's spec fields, the derived comment facts, its approvals, its attention owners and its workflow gates — without the comment thread. The detail route `GET /tasks/:id` is unchanged by this design, so the visible board and every human-facing consumer are unaffected.

**Why the conditional read is per task.** The compact route is read one task at a time, by short-lived automation processes that poll repeatedly. It carries its own durable **per-task** revision (`TaskProjectionRevision`, keyed by task id) and its own weak validator `W/"tasks-projection-v1-<revision>-<policy-hash>-<scope-hash>"`. The board's global `TaskListRevision` is not reused: a global revision is advanced by every write in the fleet, so a write to one task would invalidate every other task's cached read, and the fleet's own writes would drive the hit rate to near zero. The per-task revision is what makes "a write to one task does not invalidate another task's cached read" true.

**The triggers.** Row-level database triggers on `Task`, `Tag`, `TaskTag`, `TaskComment`, `TaskApproval`, `TaskAttentionOwner` and `TaskDependency` advance the revision of **the task the write belongs to**, inside the same transaction as the mutation — so a trigger cannot be forgotten on a write path that does not know it exists (API, migration scripts, repair scripts, every deployed instance), and a durable row is correct across multiple Fly instances and restarts, which an in-process counter would not be. Row-level, not statement-level: a statement trigger cannot know which task changed. The triggers are not column-scoped, so a write to a detail-only task column (a description edit) also advances the revision: over-invalidation, not a hidden change. Deleting a task drops its revision row, so a client holding the old validator gets the `404` rather than a validator for a task that is gone.

**Two writes reach a task other than the one they name.** The projection carries two pieces of state that do not live on the task's own rows, and both would otherwise be a hidden change:

- **A renamed tag.** The payload carries the tag **name**, so `UPDATE "Tag" SET "name" = ...` changes every task carrying that tag. The `Tag` trigger advances the revision of those tasks (found through `TaskTag`). This is the same bug class the board's list revision already fixed in `20261211010000_add_tag_list_revision_trigger`.
- **A changed dependency.** The payload embeds the dependency's live state (`id`, `title`, `status`, `completedAt`) and derives `dependencyBlocked` from the dependency's status, so a write to the dependency changes the dependent's payload — including a gate signal. A write to a task therefore also advances the revision of every task that depends on it. The fan-out stops at **one level**: a dependency's change alters the fields the dependent embeds, but it does not alter the dependent's own row, so the dependent's own dependents keep their validators.

**The conditional contract.** The route reads its revision row *before* the projection query and answers `304` with the same validator and **no body** when the request's `If-None-Match` matches (weak comparison, RFC 9110). Unknown and malformed validators are cache misses. The validator carries no task data, no user id and no credential; the response sends `Cache-Control: private, no-cache` and `Vary: Authorization` (set with `res.vary`, so an existing `Vary` is appended rather than replaced). Two hashes are folded into the validator besides the revision: the resolved required-approvals policy hash (it decides the gate verdicts the projection carries, and a policy change changes every task's payload without changing any task row) and a hash of the caller's authorization scope (the principal and its authority — never the credential), so a cache that ignores `Vary` cannot replay one scope's body to another scope. A missing revision row for a task that exists is a deploy defect and fails loudly (`500`) rather than serving a read that no validator can protect; a task that does not exist is still a `404`.

### Board read ordering and cursor contract

`GET /api/v1/tasks` has **ONE ordering relation**, and every surface that
orders task rows takes its definition from a single module:
`services/tasks-api/src/routes/tasks/_ordering.ts` (task `e1fb80f5`,
design rule R5).

**The relation is `(createdAt desc, id desc)`.** It appears as:

| Surface | Where | What it uses |
|---|---|---|
| The DB order of the plain read | `tasks.ts` — `orderBy: BOARD_ORDER_BY` | the relation |
| The DB order of the gate-narrowing read | `tasks.ts` — `orderBy: BOARD_ORDER_BY` | the relation |
| The cursor predicate (the keyset) | `cursorWhere(cursor)` | the relation |
| The in-memory sort of a complete read | `sortTaskRows` → `compareTaskCreatedAtDesc` / `compareTaskIds` | the relation |
| The test fixture's mock | `fixtureFindMany` → the route's own `compareTaskIds` | the relation |

A second definition of the ordering anywhere else is a defect, not a style
preference: the defect this task closed was exactly that — the page was
sorted by `priority` in memory while the cursor was encoded from
`(createdAt, id)`, so the board served **205 duplicate rows** and **one task
silently missing** per exhausted default read.

**The cursor is encoded from that same relation.** `page.nextCursor` carries
the `(createdAt, id)` of the last **decided** row, and the next page's
predicate is the keyset form of the relation:
`createdAt < cursor.createdAt OR (createdAt = cursor.createdAt AND id < cursor.id)`.
The second clause is the `id` tie-break and it is not optional: a
`createdAt`-only keyset either re-reads the rows that share the cursor's
`createdAt` (duplicates) or never reads them again (silent loss).

**`id` is a Postgres `uuid` (`@db.Uuid`), so it is ordered by its 16-byte
value.** The in-memory comparator `compareTaskIds` reproduces that by
comparing the canonical lowercase hex text code unit-wise (a hex digit's
value is monotonic in its ASCII code, and the hyphens sit at the same
offsets in every uuid). `localeCompare` is **not** that relation — ICU
collation is locale-dependent and is not this column's *documented* order —
and it is not used: the comparator is written to the documented order
instead, which is a hardening rather than a repair.

It is worth being precise about what is and is not broken here, because the
difference was once stated too strongly. A `uuid` column stores canonical
lowercase hex, so ICU's case folding cannot arise in it at all: over 50 000
random canonical lowercase-hex uuid pairs, `localeCompare` and the 16-byte
order never disagreed (0 / 50 000), and ICU never reported two different
canonical uuids as equal (0 / 50 000). The comparator is the byte order
because the byte order is the **documented** one — not because ICU could tie
two ids of this column. The defect this work actually removed is the
**cursor's missing `id` clause** over a non-unique sort key (205 duplicate
rows and one task silently missing per exhausted read), and that is what the
tests prove.

**What `sort` means.** A **paginated** read is served in the cursor's own
ordering. `sort` applies to unpaginated / single-page reads: the in-memory
sort runs only on a read that returns the complete set in one page (the
plain path's `!hasMore && !isContinuation`, the gate path's
`isCompleteRead`). A client that asks for `sort=priority` **and** follows
the cursor gets the cursor's ordering, by design — priority is not part of
the key, so it cannot be encoded in it.

**A short page is not exhaustion.** The server's exhaustion test is
`rows.length <= limit`, which means "the database returned fewer than
`limit + 1` rows" — and that reading is valid **only because `take` is the
constant `limit + 1`** (independent of the page slots still free). A page
shorter than the limit is therefore **not** a promise that the board
continues: the gate-narrowing path filters rows after the fetch, so a page
can come back short while survivors remain behind the cursor.

- **Exhaustion is `page.hasNextPage === false`.** It is the only signal.
  A client that stops because a page came back short stops early and misses
  rows.
- **Read to exhaustion by following `page.nextCursor`**, and compare
  `rows read` against `distinct ids` — if they differ, the read duplicated
  or dropped a row. That comparison is what the census in
  `pending_tech_design_approvals.py` prints.

### Task change stream (SSE)

`GET /api/v1/tasks/stream` (task `a3eaf271`) is the notification channel for the
Tasks board. It is **not** a data source: HTTP mutations stay the source of
truth, and a frame only says *which* tasks changed so the client can refresh
those tasks instead of re-downloading the whole list.

**Auth and route.** The stream sits behind the same `requireAuthenticatedUser`
chain as the rest of `/api/v1/tasks` — no separate credential, no new auth
path. It is mounted *before* the task router so `/tasks/stream` is not
swallowed by `GET /tasks/:id`.

**Frames.** Every frame is an SSE `id:` / `event:` / `data:` triple. The `id`
is the cursor.

| Event | Data | Meaning |
|---|---|---|
| `hello` | `{cursor, serverTime}` | Always the first frame. `cursor` is the current head of the durable cursor. |
| `task-change` | `{cursor, taskIds[], kinds[], changedAt}` | One or more committed task mutations: the changed task ids, the matching change kinds, and the new head cursor. |
| `resync` | `{reason, cursor}` | The client cannot catch up incrementally and must reload the full list. `reason` is `cursor_expired` (the cursor is older than the retention window), `pending_overflow` (the per-connection pending map hit its cap) or `lag_timeout` (the client could not keep up within the grace window). |
| `heartbeat` | `{cursor, ts}` | Keepalive every 15 s. Carries no task ids. |

**Durable cursor — the shared notification mechanism (AC4).** The fan-out
mechanism is a durable Postgres cursor, not an in-process emitter: the
append-only `TaskChangeEvent` table (`seq` monotonic BigInt, `taskId`, `kind`,
`actor`, `changedAt`). Every committed task mutation writes its cursor row
**inside the mutation's own transaction**, so the cursor can never describe an
uncommitted change and a committed change can never be missing from it. Each
API instance runs its own `ChangeHub` tailer over that same table, which is
what keeps the stream correct when more than one Fly instance is live (a
production canary deploy runs two) and across restarts.

**Catch-up and reconnect.** A client reconnects with the `Last-Event-ID`
request header set to the last cursor it saw; the server replays the rows
after that cursor. A cursor older than the retention window cannot be
replayed, so the server answers `resync` with reason `cursor_expired` and the
client reloads the full list. `resync` is also the answer when a client falls
too far behind, so a slow client degrades into a reload rather than an
unbounded in-memory queue.

**Reload causes and diagnostics (task 19690ed8).** Every client-side reload
of the board is labelled with a cause (`initial`, `mutation`, `poll`,
`fallback-poll`, `window-focus`, `tab-visible`, `stream-resync`,
`stream-overflow`), and the `resync` frame's `reason` and `cursor` are
retained rather than discarded.
The client keeps the last 50 reload events and exposes them as a copyable,
timestamped trace; the server logs every `resync` it sends with the same
reason and cursor (`[tasks-api] task stream resync`), so the client trace
and the server log correlate on the cursor. A background catch-up reconciles
the incoming list **by id** over the rows already on the board instead of
replacing the array, so a write to an unrelated task cannot move a card the
viewer is reading, and a row that is unchanged keeps its object identity so
it is not re-created. A background catch-up also preserves the viewer's
**reading position**: the board anchors on the topmost card still visible in
the viewport and, if the content above it changed height, scrolls by the
difference so that card stays where the viewer left it. The anchor is
honoured only while the viewer has not scrolled since it was captured, and a
user-initiated reload keeps its existing behaviour.

**The fallback-interval poll is a separate trigger (task 19690ed8).** When
the stream cannot be established the board polls on the fallback interval
(`TASKS_API_SSE_FALLBACK` path) with **no server frame involved**, so that
reload is recorded as `fallback-poll` — carrying the interval that drove it
and the stream status at the time — instead of the ordinary `poll`. The
trace also records the stream's transitions (`stream-status`: `live`,
`fallback`, `idle`), so a trace of steady 30-second reloads says whether the
stream was up. The internal `connecting` retry state is not recorded: a
fallback board retries forever, and that churn would push the reload events
out of the bounded trace. This matters because the two triggers AC1 names —
"resync reason, or fallback-interval poll" — are only distinguishable when
the stream's status is in the trace.

**On-demand resync capture (task 19690ed8).** `apps/tasks/scripts/capture-resync-repro.mjs`
connects to `GET /api/v1/tasks/stream` the way the board does — same endpoint,
same `Last-Event-ID` resume header — and records the first `resync` frame:
the reason the server names, the cursor it wants the client to resume from,
and a timestamp. The capture exists because the client-side trace cannot
produce the evidence on its own: it only records a cause *after* the server
has sent a frame, so a trigger that never reached the browser left no record
at all. The credential is read from the environment and is never written to
the evidence record.

**Per-connection limits (AC2).** At most one frame per
`TASKS_API_SSE_MIN_INTERVAL_MS` (500 ms); at most
`TASKS_API_SSE_MAX_IDS_PER_EVENT` (200) task ids per frame; at most
`TASKS_API_SSE_MAX_PENDING_IDS` (500) distinct ids buffered per connection
(overflow emits `resync`); a connection that cannot drain within
`TASKS_API_SSE_LAG_GRACE_MS` (10 s) is closed with `resync`. Concurrent
streams are capped at `TASKS_API_SSE_MAX_CONNECTIONS` (100) — over the cap the
endpoint answers `503` with `Retry-After`.

**Env knobs.** Every knob has a default, so there is no new required env var
and no new deploy-time gate: `TASKS_API_SSE_TICK_MS` (250),
`TASKS_API_SSE_MIN_INTERVAL_MS` (500), `TASKS_API_SSE_MAX_IDS_PER_EVENT` (200),
`TASKS_API_SSE_MAX_PENDING_IDS` (500), `TASKS_API_SSE_LAG_GRACE_MS` (10000),
`TASKS_API_SSE_MAX_CONNECTIONS` (100), `TASKS_API_SSE_RETENTION_MS` (1800000),
`TASKS_API_SSE_BATCH_SIZE` (500), `TASKS_API_SSE_HEARTBEAT_MS` (15000).

**Edge and proxy.** The response is a stream, so the platform nginx must not
buffer it. `infra/cloud/platform/nginx.conf.template` routes
`/api/v1/tasks/stream` (and the provider host's `/tasks-api/api/v1/tasks/stream`
fallback) with `proxy_buffering off` and a long read timeout. With default
buffering the frames are held until the buffer fills and the stream looks dead.

---

### Narrow Workstream `Branch:`/`PR:` write (`PATCH /tasks/:id/workstreams`)

`PATCH /api/v1/tasks/:id/workstreams` (task `0626a7b6`) is a **narrow** write for the two
record-only lines of a task's `**Workstreams**` block. It exists because the general
`PATCH /tasks/:id` takes the **whole** description: a caller that only wants to refresh
`Branch:`/`PR:` must reproduce the acceptance-criteria text byte-for-byte, and a botched
reproduction trips the spec drift guard and flags the approval for revocation. That cost is
why the update was skipped under time pressure in the first place — the record was allowed to
go stale because the safe write was too scary to make. This endpoint makes the write narrow
enough that an automated caller (a PR-event webhook, the `pr-open` tooling) can make it
without ever holding the description.

**The request.** Every field is an optional string, but at least one of `branch` / `pr` must
be present.

| Field | Meaning |
|---|---|
| `branch` | The branch name to record on the selected bullet's `Branch:` line. Empty (after trimming) is rejected. |
| `pr` | The PR URL to record. Empty (after trimming) is rejected. |
| `prState` | Optional state annotation for `pr` — one of `opened`, `ready_for_review`, `merged`, `closed`. |
| `owner` | Which workstream bullet to write. Needed only when the task has more than one bullet. |

**The response.** `200` with the full task payload under `data`, plus `changed: true|false`.
A replay that produces the same description answers `changed: false` and writes nothing —
the write is idempotent by construction.

**Which bullet is written.** The section shape mirrors the Lobster's Rust parser
(`agents/workflows/feature-task/src/product_spec_parsing.rs`): a `**Workstreams**` heading,
then top-level `- ` bullets, each carrying an `Owner:` tag. A bullet with no `Owner:` tag
defaults to `Implementer`.

- With `owner` given, the bullet whose owner matches (case-insensitively) is selected.
- With no `owner`, a task that has exactly one bullet is unambiguous and that bullet is selected.
- **Anything else is refused.** More than one candidate is `409 WORKSTREAM_OWNER_AMBIGUOUS`
  ("name the owner explicitly"); an owner that is not on the task is
  `404 WORKSTREAM_OWNER_NOT_FOUND`. An ambiguous task must not be silently mis-recorded —
  guessing which bullet was meant writes a truthful-looking value into the wrong place.

**The AC-text-invariance guarantee.** The endpoint never accepts acceptance-criteria text,
and it rewrites only the `Branch:` / `PR:` lines of the selected bullet (inserting them
directly after that bullet's `Owner:` line when the bullet has neither). Every other byte of
the description comes back unchanged, so the AC text is byte-identical **by construction** —
and the route asserts it anyway before writing: if `acceptanceCriteriaText(new)` ever differs
from `acceptanceCriteriaText(old)`, the write is refused with `409 AC_TEXT_CHANGED`. The
stored `specChecksum` is never recomputed and never resynced by this endpoint; it stays
LOCKED, so a workstream refresh can never flag spec drift and can never revoke a Tom or Quinn
approval. (Contrast `PATCH /tasks/:id` with `resyncSpecChecksum: true`, which is restricted
to Tom and Quinn precisely because that write *does* change the AC baseline.)

**The PR list is additive, never destructive.** A task may legitimately list many PRs (one
task in the field lists 29). Existing entries are kept, de-duplicated by URL, and the new URL
is appended; a URL that is already present keeps its position and only has its state
annotation refreshed, so replaying an event is a no-op. The `(pending)` sentinel is treated as
an empty list and is replaced on the first real write. The list is never truncated.

**Concurrency and change notification.** The description update and the durable change-cursor
row commit in one transaction. Two concurrent writers can still race on the description (the
row is not locked), so a lost update can at worst revert another workstream field — it can
never revert the AC text, because no writer sends AC text. The `TaskListRevision` and
`TaskProjectionRevision` database triggers fire on the `Task` row update, so the list and
projection ETags invalidate automatically; no manual revision bump is needed and none is done.

**Auth.** The route sits behind the same `requireAuthenticatedUser` chain as the rest of
`/api/v1/tasks` — no separate credential, no new auth path. The authenticated actor is
recorded as the change actor.

**Errors.**

| Status | Code | Cause |
|---|---|---|
| `400` | `INVALID_TASK_ID` | The id is not a 36-char UUID. |
| `400` | `INVALID_WORKSTREAM_FIELD` | A supplied field is not a string. |
| `400` | `WORKSTREAM_FIELDS_REQUIRED` | Neither `branch` nor `pr` was supplied. |
| `400` | `BRANCH_EMPTY` / `PR_EMPTY` | The value is empty after trimming. |
| `400` | `INVALID_PR_STATE` | `prState` is not one of the four known states. |
| `400` | `WORKSTREAMS_SECTION_MISSING` | The description has no `**Workstreams**` section. |
| `404` | `TASK_NOT_FOUND` | No live (unarchived) task with that id. |
| `404` | `WORKSTREAM_OWNER_NOT_FOUND` | The named owner has no bullet on this task. |
| `409` | `WORKSTREAM_OWNER_AMBIGUOUS` | More than one candidate bullet; name the owner. |
| `409` | `AC_TEXT_CHANGED` | The write would change the AC text; refused by the invariance guard. |

**What it does not do.** `Branch:`/`PR:` remain **record-only**: no gate reads them, so a
stale value still blocks nothing. The value of this endpoint is that the record stops lying
at the moment the PR event happens — the correctness of the field comes from the write being
in the same action as the PR, not from a sweep that repairs it afterwards.

### Workstream freshness at PR-action time (`sync-task-workstream`)

The endpoint above is the safe *write*; this is the *event* that makes it happen without an
agent having to remember it. `.github/workflows/sync-task-workstream.yml` (task `0626a7b6`)
runs on `pull_request` `opened` / `ready_for_review` / `closed` and refreshes the task's
`Branch:`/`PR:` lines at PR-action time. It is the design's mechanism (A); the agent-side
command sequence (mechanism B) writes the same values through the same endpoint, so whichever
lands first the record is correct and the second is a no-op.

**How a PR is matched to a task.** The branch name is the only existing link from a PR back
to a task: `task-{first 8 chars of the task UUID}-{slug}`. A head ref that does not match
that shape is skipped with a logged reason. The 8-char prefix is then resolved to the full
task id in two steps: a `?q=`-narrowed list read filtered by id prefix (the cheap path), and
if that misses — which happens exactly when the task's own `Branch:` line still reads
`(pending)`, i.e. the case the whole mechanism exists for — one board read
(`?limit=10000`) filtered the same way. There is no dedicated id-prefix endpoint: `q` only
accepts a full UUID (`services/tasks-api/src/routes/tasks.ts`), so the fallback is the only
way to resolve a task whose description does not yet name its branch.

**Cost coupling.** The fallback is a full board read, and the board read is the same route
whose delivery-evidence comment join task `61a4a22b` is moving into Postgres. The workflow
therefore prefers the narrowed `?q=` read and only falls back to the board read when the
narrowed read cannot resolve the task.

**The write.** One `PATCH /api/v1/tasks/:id/workstreams` with `branch`, `pr` and `prState`
(`opened` / `ready_for_review` / `merged` / `closed`; a `closed` event that carries a merge
timestamp is recorded as `merged`). No `owner` is sent, so the endpoint's own rule applies: a
single workstream bullet is unambiguous and is written, while an ambiguous task is refused
with `409` — the job logs that as a skip rather than guessing which bullet was meant.

**The read-back.** The job re-reads the task in the same run and fails when the branch or
the PR URL is not in the description. That is the point of the mechanism: there must be no
window in which a PR exists and the record still reads `(pending)`, and a stale field has to
be a loud failure rather than a silent pass.

**Every read is status-aware.** `curl` without `--fail` exits 0 on an HTTP error, and an
error body carries no `data` — so an expired credential or a 5xx that survives the retries
looks exactly like "no task carries that prefix". The job would then skip the write and go
green while the record still reads `(pending)`, which is the exact failure this mechanism
exists to remove. So both resolution reads (`?q=` and the board fallback) and the read-back
capture the HTTP status, require `200`, and require the expected body shape (`.data` an array
for the list reads, an object for the single-task read). A network failure, a non-`200`, or an
unexpected shape fails the job with the offending body printed. "Skip with a logged reason" is
reserved for a genuine `200` that carries no matching id.

**Skips, not failures.** A fork PR (no repository secrets), a head ref that is not a task
branch, an unsupported event, a task prefix that no `200` read resolves, and a `409
WORKSTREAM_OWNER_AMBIGUOUS` write are skipped with a logged reason. Every other write
refusal fails the job — including `409 AC_TEXT_CHANGED`, which means the record was **not**
updated. A refusal reported as a skip is the same lie as a stale record.

**Credential.** The workflow uses the repository's existing Tasks API service credential
(`PRODUCTION_TASKS_API_APPROVAL_SERVICE_CREDENTIALS_TOKEN`, falling back to
`TASKS_API_APPROVAL_SERVICE_CREDENTIALS_TOKEN`) as a Bearer token against
`https://tasks-api.sindustries.co.nz/api/v1`, overridable with a repository variable. The
credential is a general service credential, not a dedicated one scoped to this route; the
tech design's open question about a narrower `workstream_sync` actor is still open and is
recorded against the task, not silently decided here.

**Replay.** `workflow_dispatch` with `pr_number` and `event_kind` re-delivers a historical
PR event through the same path. That is how the AC4 regression cases are exercised against
`feb028e2` and `a40542a6`: the write is idempotent, so a replay is safe to run repeatedly.

#### The agent-side path (`set-task-workstream.sh`)

The workflow above is mechanism (A). The agent's own PR command sequence is mechanism (B), and
it is the same write through the same endpoint: `agents/skills/dev/pr-open/scripts/set-task-workstream.sh`.

The script resolves the task from the branch name (`task-{first 8 chars of the task UUID}-{slug}`
— the only link from a PR back to a task), using the same two-step resolution the workflow uses
(a `?q=`-narrowed list read filtered by id prefix, then one board read as the fallback), then
issues one `PATCH /api/v1/tasks/:id/workstreams` and reads the task back in the same run. It
derives the PR state from GitHub when `--pr-state` is not given (`OPEN` + draft -> `opened`,
`OPEN` + not draft -> `ready_for_review`, `MERGED` -> `merged`, `CLOSED` -> `closed`), and
`--dry-run` resolves and prints without writing.

**It exits non-zero when the write does not land, and that failure is meant to fail the PR
command sequence.** It classifies on the machine-readable `error.code`, never on the status
alone, because one status carries more than one meaning. A `404` is a deployment gap only when
the code is absent; `404 TASK_NOT_FOUND` is a missing or archived task and `404
WORKSTREAM_OWNER_NOT_FOUND` is a `--owner` that matches no bullet, and neither is fixed by a
deploy. A `409` is benign only when the code is `WORKSTREAM_OWNER_AMBIGUOUS` (name the owner
with `--owner`); `409 AC_TEXT_CHANGED` is a refusal — the record was not updated and no
`--owner` value can make the write permitted. Its reads are status-aware for the same reason
as the workflow's: a read that fails is reported as "the API could not be read", never as "no
task matches that prefix".

The script replaced a prose step in `pr-open/SKILL.md` §5 that told the agent to PATCH the task
description by hand. That step was the defect: it sat after `gh pr create` / `gh pr ready`, it
was the step most likely to be dropped when the command sequence failed, and it sent the whole
description back (so a botched write could trip spec drift and revoke an approval). The skill
now carries the script as part of the same sequence, and `pr-process/SKILL.md` carries the
matching calls for the ready-for-review and merge moments.

Because both mechanisms write the same values, whichever lands first the record is correct and
the second is a no-op.

---

## Consumers and runbook

| Consumer | Base URL | Use |
|---|---|---|
| `apps/tasks` (frontend) | `http://localhost:4000/api/v1` (dev) | Human task management UI |
| `agents/skills/ops/tasks-api/tasks_api_client.py` | `TASKS_API_BASE_URL` (required) | Agent automation (Quinn heartbeat, Rowan workflow, feature factory) |
| `agents/workflows/feature-task/run.py` | `TASKS_API_BASE_URL` (prodlike is the fallback) | Feature factory lobster orchestration |
| `agents/workflows/feature-task/code-task.lobster.yaml` | `TASKS_API_BASE_URL` | Code-task lobster orchestration |
| `agents/workflows/content-tasks/run.py` | `TASKS_API_BASE_URL` (via the shared client) | Content task lobster orchestration |

Agent tooling targets the **live route** in `TASKS_API_BASE_URL`, which is owned by `~/.openclaw/.env`. Since the 2026-11-23 production cutover that route is `https://tasks-api.sindustries.co.nz/api/v1`. `http://localhost:4001/api/v1` is the **prodlike local-dev fallback only** — it is what a caller gets when the runtime environment carries no route. The dev stack (`4000`) is for Rowan's implementation work only.

Two mechanisms keep that true, and both are mechanical:

- `agents/skills/ops/tasks-api/tasks_api_client.py` **requires** `TASKS_API_BASE_URL` and exits rather than silently falling back to prodlike.
- `node tests/cloud/scripts/check-agent-caller-routes.mjs` fails CI when a caller hard-assigns a prodlike origin, curls one, or pairs a request method with a prodlike URL. It allows the origin as the *default* of a route variable, and allows prose that merely mentions one. It scans `agents/crons`, `agents/definitions`, `agents/skills` and `agents/workflows` — the trees an agent or a cron actually executes.

Note the boundary: that gate checks for a caller **pinning** an origin, not for a document **claiming** one. A doc that says agent tooling targets prodlike passes CI while sending the next reader to the wrong stack.

### Runbook

- **Schema migrations:** `services/tasks-api/prisma/migrations/`. Never write raw SQL. Always `prisma migrate dev` in dev first, then validate in prodlike. Duplicate migration prefixes are rejected by CI.
- **Trigger functions must pin their `search_path`:** a trigger body that references a table by an **unqualified** name is resolved against the **calling session's** `search_path`. The DSN's `?schema=` configures Prisma, not the Postgres session, so a production session runs `"$user", public` while the platform tables live in `tasks_api` — an unpinned trigger therefore turns every write to its table into a 500 (incident `tasks-api-production-write-500-trigger-search-path-2026-12-12`). Create every trigger function with `SET search_path FROM CURRENT` in the same migration that creates it, and never edit an already-applied migration to fix it (its checksum is recorded in every environment). `scripts/check-trigger-search-path.mjs` runs in the `tasks-api tests (unit + db integration)` CI job and fails the build on an unpinned trigger function; the runbook is `infra/runbooks/tasks-api-production-write-500-trigger-search-path.md`.
- **Startup migration gate:** the Tasks API's `predev` lifecycle hook runs `prisma migrate deploy` before the local development server is allowed to serve. A pending migration therefore lands before the generated Prisma client can begin selecting columns the database does not yet have. `prisma generate` runs after the migration succeeds. `prestart` deliberately runs `prisma generate` only: the Fly path applies migrations through the app's `release_command`, so a machine start, restart or scale-up never needs database write access from inside the container.
- **Startup schema preflight:** immediately before opening the HTTP listener, the service compares the `TaskApproval` scalar and enum columns in the generated Prisma DMMF with `information_schema.columns` in the effective Prisma schema. The effective schema comes from the configured `DATABASE_URL` (`?schema=`) and falls back to the connection's `current_schema()`. If the table or any selected column is missing, startup fails with the missing column and the migration that adds it; it does not open a listener that would return P2022/500 for every read.
- **Seeding:** `scripts/dev/reset-db.sh` — dev only. Blocked on prodlike intentionally to protect the validation dataset.
- **Restart API after migration:** `make up MODE=prodlike` applies pending migrations on container start.
- **Spec drift rejection on PATCH:** returned as `409` with the stored vs. current checksum. Treat as scope drift: wait for Tom re-approval rather than hand-editing ACs. The lobster resync path is the exception (see [Spec Checksum Safeguards](#spec-checksum-safeguards-factory-v2-last-grandfathered-edit)).
- **Dependency appears blocked but `blocked` is false:** check `dependencyBlocked` — this is expected when an unfinished dependency exists. The two signals are independent.
- **PATCH rejects a dependency update:** inspect error code for self-reference, archived dependency, missing task ID, invalid UUID, or direct circular dependency.
- **Stale task comments mention an old PR:** read the latest task comments; lobster state may retain old `prUrls`. Current task comments and workstream fields are the source of truth.
- **Rowan queue says a `doing` implementation task is waiting externally:** that should only happen when the latest `[implementer-prs]` delivery still points exclusively at live open PRs that are genuinely waiting on review or CI. Closed-unmerged delivery comments remain `ACTIONABLE` until Rowan opens a replacement PR.
- **Rowan queue says a `doing` implementation task is `ACTIONABLE` because its delivery PR is merged:** a merged delivery PR has three distinct states, and the queue reads them from the PR body (task `d668dcab`). An AC that is PRESENT but UNTICKED in the delivery body is still open - the remaining step is the one the AC names (a human operations step, not code) - so the task is `WAITING_EXTERNAL`, with a reason naming the merged PR and the uncovered AC labels. An AC ABSENT from the delivery body was never delivered, so the implementer still owes it and the task stays `ACTIONABLE`. A merged delivery whose ACs are all covered is NOT parked: the next step is to advance the task. "Waiting for promotion is not a verified blocker" is not a reason an assignee can act on and does not appear in any verdict.
- **Malformed UUID on any path parameter:** `GET` / `PATCH` / `DELETE /tasks/:id` and `POST /tasks/:id/comments` now return `400 INVALID_TASK_ID` (PR #271). Pass full 36-char UUIDs; the 8-char lobster prefix is display-only.

---

## Workflows: feature / code / content

All three workflows reuse the same Rust binary (`agents/workflows/feature-task/`). The lobster YAML selects a smaller subset of subcommands and a smaller tag vocabulary. State comments persist `workflow: "<workflow-name>"` in the `[lobster-state]` block so the three pipelines stay distinguishable on re-runs.

### Feature-task workflow

Take approved feature tasks through implementation, review, merge, and post-merge cleanup without a bespoke Telegram approval flow. The workflow is the durable path Tom approves intent through and Rowan ships code through — feature work should land only when the GitHub review state is green and the system spec is in place.

#### Pipeline

```
ready ─────→ doing ─────→ acceptance ─────→ done
   ↓            ↓              ↓
blocked    in-flight       blocked (PR review)
   ↓            ↓              ↓
ready-      blocked        waiting
checks      (CI / spec)    (Tom approval)
```

The Lobster YAML composes the Rust CLI commands into status transitions. The Python wrapper discovers active tasks and runs the Lobster pipeline for each.

**`ready` — gate checks before implementation**

- Rust command: `feature-task ready-checks`
- Required to pass before `ready → doing`:
  - `taskType: feature` is set on the task
  - Linked product spec exists and is approved by Tom (sign-off recorded in spec or comment)
  - `[tech-design] <url>` task comment exists (durable first-class `tech_design_url` field is the eventual home)
  - `[tech-design-approved] true` task comment exists (Quinn writes this after Tom signs off)
  - No spec drift (`specChecksum` matches current AC JSON)
- Failed checks produce a task comment listing each failed criterion

**`doing` — implementation**

- **Owner:** Rowan, working on the agreed worktree branch
- All changes land via PR (no direct pushes to `main`)
- `[implementer-prs] <url>` task comment lists every open PR (legacy alias `[rowan-prs]` still accepted)
- `[openclaw-needed]` task comment if any `.openclaw` file edits are required (with proposed diff + rollback note) — Rowan does not touch `.openclaw/` directly
- PR body lists every parent task AC checked off with evidence annotations
- PR body includes a `## System Spec` section (see below) — a documentation convention, not a lobster gate
- When implementation is complete, post `[implementer-prs] <url>` task comment
- Rust command: `feature-task verify-delivery` runs after the `[implementer-prs]` signal to confirm PRs, CI state, and AC text

**`acceptance` — review and gate enforcement**

- Owner: Tom reviews the PR; Rowan addresses `CHANGES_REQUESTED` feedback on the same branch
- Required to pass before `acceptance → done`:
  - All PRs linked from `[implementer-prs]` are merged
  - GitHub review state on every linked PR is `APPROVED` (no `CHANGES_REQUESTED` outstanding)
  - CI on the merged commits is green
  - No `[openclaw-needed]` pending without matching `[openclaw-done]` from Quinn
  - `[qa-ac-verified] true` task comment from Tom
- Rust commands: `feature-task feedback-aggregate`, then `feature-task post-merge`

**`## System Spec` PR body section (documentation convention, not enforced):** PR authors note in the PR body whether `docs/systems/<file>.md` was written or updated, or give a short reason why not. The lobster does not parse or validate this section — it was removed (2026-07-26) after repeated regex gaps (the parser couldn't distinguish an actual declaration from an incidental mention of an existing doc, and had no way to validate declaration quality). Doc content is too varied to check reliably in code; system-spec upkeep is now judgment-based, checked by the reviewer, not the lobster. See `agents/skills/dev/pr-open/SKILL.md` for the canonical PR body template.

**AC text check (doing → acceptance, pre-merge):** before the lobster will let the task advance from `doing` to `acceptance`, it compares every task description AC against the **open** PR body. Every AC must appear in the PR body as a `- [x] **AC<N>` line — not a bullet, not `- [ ]`, not plain prose, not a `✅` emoji. The `- [x]` form is required because it is the only signal the lobster can machine-parse to confirm the AC is covered by this PR (or by a referenced merged predecessor PR on the same line, e.g. `PR #285`). The line must also carry an evidence annotation `(testID|not tested|not code|pr)` per `agents/skills/dev/pr-open/SKILL.md`. If an AC is missing, has altered text, lacks the checked-checkbox form, or lacks the evidence annotation, the transition is blocked with a `[feature-task-progress-checklist]` comment listing the specific failures — the task stays in `doing` until Rowan opens a fix PR that lists every AC verbatim with evidence. Tom may edit ACs in the task description during QA — spec drift does not block this gate (it is covered by the resync feature; see task b2ab54db). Rule added per Tom's 2026-07-25 21:12 NZST feedback after PR #296 shipped with ACs as bullets + ✅ emoji.

**AC shape on the task side is parsed, not ignored:** the same parser reads the task description's acceptance criteria and the PR body's AC lines. A task description that writes its criteria as prose bullets (`- AC1. …`, `- AC1: …`) now parses to the same `(label, text)` entries as the canonical `- [ ] AC1: …` form, so such a task is *graded* instead of passing vacuously — previously zero criteria were parsed, the gate had nothing to check and returned no failures, and a real evidence failure stayed hidden. Recognition on the task side does not relax the delivery side: a PR body still has to carry `- [x] **AC<N>` lines, because an unmarked prose line carries no recorded tick and is therefore not a delivery claim. Shipped by task `6bf6e9a4` (the third instance of the `approvalTokenVacuity` family, after `307cb2d3` and `58e5523b`).

**Creation-time AC shape gate (`POST /tasks`, `PATCH /tasks/:id`):** a task can no longer be created — or re-described — in a shape the gate cannot grade. `services/tasks-api/src/lib/taskAcFormat.ts` rejects a create/patch with `AC_FORMAT_NOT_CANONICAL` when a list item whose first token is an AC label is not the canonical `- [ ] AC<n>: <outcome>` form (the prose `- ACn. …`, dash-separated `- [x] ACn - …` and numbered `1. ACn: …` shapes), and with `AC_SECTION_NOT_GRADEABLE` when the description declares an Acceptance Criteria section but contains no criterion the gate can parse. The create path **rejects rather than normalises**: the task's `specChecksum` is computed over the description's checkbox bullets (`specChecksumForDescription` → `acceptanceCriteriaText`), so a server-side rewrite would silently invalidate the caller's checksum and make every later patch report spurious acceptance-criteria drift. The canonical pattern used by the gate is byte-identical to `CANONICAL_AC_LINE_RE` in `agents/workflows/feature-task/src/ac_parsing.rs`, and a cross-language parity test fails if the two grammars drift apart — two parsers drifting apart is how this defect family started. Shipped by task `6bf6e9a4` (AC3).

**A reference to an already-defined AC is not a new criterion attempt:** rule 1 above fires on ANY list item whose first token is an AC label — including a bullet that merely MENTIONS an already-defined criterion rather than trying to define a new one (`6bf6e9a4`'s own description had exactly this shape in its Scope section: `- AC1 (already written above) covers the task-description side.`, after AC1 was already defined canonically earlier in the same description). Because the same check runs on `PATCH /tasks/:id`, that rejected the task's own re-description forever — including the Tom/Quinn `resyncSpecChecksum` path. The gate now collects every AC label matched in the CANONICAL form anywhere in the description in a first pass; a later (or earlier) line whose first token is the SAME label but is not itself canonical is treated as a cross-reference to the existing definition and is exempt from `AC_FORMAT_NOT_CANONICAL`. A label that never appears canonically anywhere in the description is still held to the full rule, so the vacuous-grading risk the gate exists to prevent is unchanged for every other label — only a label that already has a real, gradeable definition elsewhere gets the exemption. **The exemption is scoped to bullets the Rust AC gate does NOT read as a criterion.** A same-label bullet in the Rust gate's PROSE form (`- AC1: ...`, `- [x] AC1 - ...`, `- AC1. ...`) is not canonical in the TS gate but IS a criterion in the Rust gate (`PROSE_AC_LINE_RE` in `agents/workflows/feature-task/src/ac_parsing.rs`), so accepting it would leave the two parsers disagreeing about the same description: the Rust gate would read TWO entries for one label while `specChecksum` is computed over the canonical bullets only. Such a bullet therefore stays `AC_FORMAT_NOT_CANONICAL`. The TS gate asks the Rust gate's OWN grammar for the answer — the pattern is asserted byte-identical to `PROSE_AC_LINE_RE` by a cross-language parity test, because two grammars drifting apart is how this defect family started. Shipped by task `c956910e`.

**Creation-time AC COVERAGE gate (`POST /tasks`, `PATCH /tasks/:id`):** the shape gate above fires only on something that LOOKS like an attempt at a criterion — an AC-labelled item in the wrong shape, or a declared Acceptance Criteria section with nothing parseable under it. A description with NEITHER returned `null` — no violation — so a `code`/`feature` task could still be created with ZERO acceptance criteria, and the AC-coverage gate then graded it against ZERO criteria and passed it vacuously. `findAcFormatViolation` now takes `requireAcSection`, and both routes set it from `acCoverageRequiredForTaskType`: the requirement applies to the two task types the coverage gate actually grades (`code`, `feature`) and to no others. `research` and `content` have no coverage gate and are exempt, and an untyped task is not graded, so demanding criteria it will never be graded against would reject descriptions the gate is happy with. Such a description is rejected with the new, distinct error code `AC_SECTION_MISSING`; a description that DECLARES an Acceptance Criteria section with nothing parseable under it keeps `AC_SECTION_NOT_GRADEABLE`, and a malformed AC-labelled item keeps `AC_FORMAT_NOT_CANONICAL` — the new rule adds the omission case, it does not replace the other two. An ABSENT description is the same omission case: a `code`/`feature` task with no description at all (or a whitespace-only one) declares no acceptance criteria, so `POST /tasks` rejects it with `AC_SECTION_MISSING` rather than creating an AC-less task — the Tasks app reaches that path whenever the create form's description box is left empty. The PATCH path decides on the EFFECTIVE task type (a PATCH may change it) and the EFFECTIVE description (this PATCH's description when supplied, else the stored one), so a task cannot be re-described into an ungraded shape, nor flipped from `content` to `code` without criteria, nor have its criteria cleared with an empty description. The gate runs on PATCH whenever the request carries a description or a taskType — that is, whenever the request can change the coverage-relevant state; a request that carries neither (an attention-owner write, a workflow handoff, a status change) leaves the stored shape untouched and is not this gate's business. The committed regression fixture is `services/tasks-api/test/fixtures/ac-section-missing-cases.json`. Implemented by task `14c91c63` (AC1-AC4).

**Merged delivery guard (doing → `qa_agent`):** a PR contributes implementation evidence only after it is merged. If a current, non-superseded delivery PR contains checked task AC lines, the lobster blocks the QA handoff with a `[feature-task-progress-checklist]` failure until that PR is merged. A merged predecessor may continue to provide evidence for a multi-PR delivery; docs-only or other PRs without checked AC lines do not trigger this guard. The QA gate is requested only when this check, the AC/evidence checks, and the mechanical evidence gate all pass. This prevents Ash from verifying an open or stale implementation PR that is not yet on `main`.

Note: prior versions of this workflow ran an equivalent AC text check at the `post-merge` stage (the "QA bounce") that moved a task back from `acceptance` to `doing` if the latest merged PR's AC text didn't match. That path was removed because it triggered after merge, forcing a wasteful revert + fix-PR round-trip. The check now runs pre-merge so mistakes are caught before the PR is merged.

**Delivery-evidence AC states (task `d668dcab`):** the merged-delivery coverage check distinguishes three states for each task AC, because "present but unticked" and "absent" have different remedies and different owners. An AC whose text is **present** in a delivery PR body but **unticked** (`- [ ]`) is reported as `<AC> present but not ticked in <PR> — tick it with its evidence, or record that it is a human operations step`: the remaining step is the one the AC names, and for a human operations step that is not the implementer's. An AC with **no** text in the body is reported as `<AC> absent from the delivery PR — include the AC with evidence in one of the implementation PRs`: the implementer still owes it. The single old message ("missing from delivery PRs") collapsed the two states and sent human operations steps back to the implementer on every pass — that is what held task `c62e8f4e` at the queue's top candidate with a reason no assignee could act on. Implementation: `agents/workflows/feature-task/src/ac_parsing.rs` (`task_acs_vs_delivery_pr_failures`, `collect_unticked_delivery_ac_entries`).

**Mechanical-evidence gate (doing → acceptance, task 5e35dc25):** after the lobster's `verify_delivery` runs the AC text / evidence annotation checks above, it runs the structural evidence gate in `agents/workflows/feature-task/src/ac_parsing.rs:mechanical_evidence_failures`. For each AC's parsed evidence it verifies (a) `(testID: <test_file>)` cites a test file in the PR diff, (b) `(not tested: <reason>)` remains an explicit human exception, (c) `(pr: <file_path>)` cites a file in the PR diff (`#N` and URL siblings are accepted by structure), and (d) `(not code: <reason>)` always passes. Ordinary test-name citations are execution evidence for GitHub CI and Ash; the lobster does not rerun them against its local checkout. Failures land in the same `[feature-task-progress-checklist]` bucket as the AC text checks — the assignee sees one comment per sweep with all structural + text problems grouped. **Gate ordering:** structural checks run first; if any fail, the lobster short-circuits and emits a `[qa-agent-blocked]` comment so the next sweep re-runs against a fresh PR state. Ash's structured `qa_agent` approval remains the semantic/external-check verification. Task 5e35dc25 is the full design; the gate's file/path checks remain lobster-side while test execution is owned by CI/Ash.

**PR AC evidence formats:** the canonical process lives in `agents/skills/dev/pr-open/SKILL.md`. Do not duplicate the accepted-format list here; the Lobster parser and `pr-open` skill are the source of truth. Historical note: `file:` evidence was removed because agents used it to cite implementation files rather than tests.

**Clippy-evidence gate (W36 audit A2, task afe39f3d):** an opt-in merge gate (`CLIPPY_ENFORCE=true`, default disabled until the clippy CI gate has been green for ≥1 week per task `55c98158`) checks every PR that touches `agents/workflows/feature-task/**` for the canonical `cargo clippy` command in its PR body. Implementation lives in `clippy_evidence_failures` (`agents/workflows/feature-task/src/pr_gates.rs`). **Fail-closed on `gh` errors (A2):** the file-list query (`pr_changed_files`) returns `Result<Vec<String>, String>` and a `gh` failure surfaces as a recorded `[feature-task-progress-checklist]` failure with the exit code and stderr — matching the existing `pr_body` Err discipline in the same function. The mechanical-evidence dispatch site (`verify_delivery`) additionally defaults `is_rust_pr: true` on `Err` so bare-Rust citations are over-checked (cargo runner) rather than under-checked (pnpm runner) during a transient `gh` blip. Empty-diff PRs (`Ok(vec![])`) preserve the existing label-only-PR contract — they do not touch the Rust workflow and do not fail the gate.

**`done` — terminal**

- Lobster writes `done` after `post-merge` checks pass
- After moving to `done`, the lobster's `post-merge` stage runs a best-effort **worktree cleanup** that removes the Rowan feature worktree (e.g. `~/workspaces/rowan/sindustries-task-<8char-prefix>-<slug>`) registered with the primary `sindustries` worktree. The cleanup is idempotent (missing paths are no-ops) and non-fatal (a failure is logged via `[feature-task-progress-checklist]` but does not block `done`). Tracked as task `ba116063-382a-446c-ab91-c01b60d9a7c3`.

#### Feature-Task Lifecycle Analytics (task f170e344)

Feature-task lifecycle analytics is the durable, queryable record of what
happened to a feature task from creation to terminal state. Every gate
failure during the lifecycle emits a `gate_failure` event, and every
successful transition to `done` (or `accepted`, when added) emits a
single `terminal_summary` event. Tom and Quinn use the weekly aggregate
to spot quality vs capacity regressions, and the per-task replay to
audit a specific task's failure history.

##### Event types

| Event type | Fields (key ones) | Emitted from | Frequency |
|---|---|---|---|
| `gate_failure` | `taskId`, `eventKey`, `gate`, `cause` (`capacity` \| `quality`), `message` | `transition_or_block`, `block_with_manual_block` in the Rust CLI | One per failure string per gate run |
| `terminal_summary` | `taskId`, `eventKey`, `terminalStatus`, `completionTimestamp`, `totalGateFailureCount`, `capacityBlockCount`, `qualityFailureCount`, `prCycleTimeSeconds`, `evidenceTypeDistribution` | `post_merge` (after move to `done`) | One per terminal transition; idempotent on re-run via stable `eventKey` |

##### Failure classification

`classify_failure(gate, failure_text)` in `agents/workflows/feature-task/src/analytics.rs` maps a free-text gate failure string to `capacity` or `quality` using case-insensitive substring heuristics. Capacity covers implementer-capacity messages, dependency blocks, and manual blocks. Quality covers missing spec / approval / assignee / evidence, CI or check failures, review `changes_requested`, drift, malformed PR body, and system-spec regressions. Unknown failures default to `quality` so dashboards never undercount when a new failure mode ships without an update.

##### API surface (Tasks API)

The Tasks API owns the analytics events table and aggregation; the
feature-task workflow is a thin client.

| Endpoint | Purpose |
|---|---|
| `POST /api/v1/feature-task-analytics/events` | Idempotent upsert by `eventKey`. Accepts a single event or a batch (max 500). Validates UUIDs and `eventType` / `cause` enums. |
| `GET  /api/v1/feature-task-analytics/tasks/:taskId/events` | Raw events for per-task replay in `(occurredAt, createdAt, id)` order. Optional `limit` (default 500, hard maximum 2,000) and `cursor` query parameters return at most 2,000 events and 1 MiB per response. The response is `{"data": [...], "pagination": {"limit", "returned", "hasMore", "nextCursor"}}`; clients follow `nextCursor` until `hasMore` is false to retrieve the complete history. |
| `GET  /api/v1/feature-task-analytics/weekly?weeks=N` | Monday-start buckets with `terminalTaskCount`, `gateFailureCount` split into `capacityFailureCount` and `qualityFailureCount`, `gateFailureRate` (null when the denominator is zero), `medianPrCycleTimeSeconds`, `p90PrCycleTimeSeconds`, and `evidenceTypeDistribution`. Reuses the `flowMetrics.isoMonday()` convention from Mission Control. |

Backed by a new Prisma model `FeatureTaskAnalyticsEvent` with
`eventKey @unique` for idempotent writes, an index on `(taskId,
occurredAt)` for replay, and a `(weekStart, terminalStatus)` index for
the weekly aggregation.

The weekly aggregation computes bucket counts in Postgres but keeps every
`terminal_summary` row in the requested window as a percentile input; percentile
inputs are never sampled or truncated. Bucket boundaries are computed in the
Tasks API using the same local Monday convention as Mission Control and passed
to Postgres as parameters, so the response remains identical to the previous
JavaScript aggregation for the same fixture data.

That aggregation's `LEFT JOIN` names the `FeatureTaskAnalyticsEvent` relation
**schema-qualified**. An unqualified relation name is resolved through the
Postgres SESSION `search_path`, not through the schema Prisma uses: the
datasource's `?schema=` qualifies Prisma's own model queries and does not set
the session path, so production's `"$user", public` session could not resolve
the unqualified name and the route returned `500` with `42P01 relation
"FeatureTaskAnalyticsEvent" does not exist` (task `bd3fafe0`). Every raw query
in the service qualifies its relation the same way, through the one resolver in
`services/tasks-api/src/lib/schemaPreflight.ts` (`tasksSchemaName()` /
`qualifiedRelation()`), which reads the schema from the datasource and falls
back to `public`. `scripts/check-no-unqualified-raw-relation.mjs` fails CI
when a raw query across `tasks-api`, `budget-api` or `content-scheduler-api`
names a quoted relation unqualified; the incident runbook is
`infra/runbooks/tasks-api-unqualified-relation-search-path-2026-12-12.md`.

##### CLI replay

`feature-task analytics replay --task-id <uuid>` prints a chronological
human-readable replay of one task's events. Returns a JSON envelope on
stdout that matches the rest of the CLI so callers can pipe through `jq`.
Non-zero exit only on invalid task IDs, unreachable API, or malformed
response; "no events" is a successful empty replay.

##### Dashboard

Mission Control renders a Feature Factory analytics panel under the Flow
dashboard (`apps/mission-control/src/tabs/FlowMetricsTab.jsx` →
`FeatureTaskAnalyticsPanel`). The panel shows:

- Summary cards for the last 8 weeks: terminal tasks, capacity failures,
  quality failures, and the gate-failure trend delta.
- Latest-active-week detail: gate failure rate, median PR cycle time,
  evidence-type summary.
- Weekly stacked bar chart (capacity vs quality failures).

All values are pure derivations of the Tasks API response — no charting
library, no new backend. Helpers live in `apps/mission-control/src/flowMetrics.js`
and are unit-tested in `flowMetrics.test.js`.

##### Operational guarantees

- **Fail-open emission.** The Rust workflow POSTs events best-effort. An
  analytics POST failure is logged to stderr and swallowed; the
  workflow never blocks on observability.
- **Idempotent writes.** Every event has a stable `eventKey` derived
  from `(taskId, gate, failure_hash, ordinal)` for `gate_failure` and
  `(taskId, "terminal", terminalStatus)` for `terminal_summary`.
  Re-running a stage or the terminal hook does not duplicate events.
- **Best-effort terminal summary.** If the GET that gathers the prior
  gate-failure counts fails, the terminal summary is still emitted with
  zero counts so downstream consumers always see a record. PR cycle
  time falls back to `null` when no PRs are merged or `gh` metadata is
  unavailable.

Lives in:
- `services/tasks-api/src/routes/featureTaskAnalytics.ts` — routes
- `services/tasks-api/prisma/schema.prisma` — `FeatureTaskAnalyticsEvent` model
- `agents/workflows/feature-task/src/analytics.rs` — emission + classification
- `agents/workflows/feature-task/src/analytics.rs` — analytics emission and terminal summaries
- `agents/workflows/feature-task/src/analytics_replay.rs` — analytics replay subcommand
- `agents/workflows/feature-task/src/main.rs` — CLI dispatch wiring
- `apps/mission-control/src/tasksApi.js` — `fetchFeatureTaskAnalyticsWeekly`, `fetchFeatureTaskAnalyticsReplay`
- `apps/mission-control/src/flowMetrics.js` — pure panel helpers
- `apps/mission-control/src/tabs/FlowMetricsTab.jsx` — `FeatureTaskAnalyticsPanel`

---

### Code-task workflow

Code tasks track implementation work that changes existing code without adding a new product capability. They cover bug fixes, security hardening, maintenance, refactors, migrations, dependency work, and architecture/service-boundary corrections.

They are lighter than feature tasks: no product spec is required. They still need enough design and review to keep risky code changes visible.

#### Pipeline

```
open ──────→ ready ──────→ doing ──────→ acceptance ──────→ done
  ↓             ↓             ↓              ↓
blocked      blocked      in-flight      blocked (PR review)
  ↓             ↓             ↓              ↓
code-task-   code-task-   code-task-     code-task-
tech-        ready-       verify-        verify-
design-      checks       delivery       delivery
check
```

The lobster dispatches `taskType: code` tasks through `agents/workflows/feature-task/code-task.lobster.yaml`. The same Rust binary that runs the feature-task pipeline is reused; the YAML selects a smaller set of subcommands.

After the code-task lifecycle-specific gates, delivery verification uses the same `verify-delivery` stage as feature tasks. Code and feature tasks therefore share the same PR, acceptance-criteria, workstream, and handoff contract; only the product-spec lifecycle and optional tech-design gate differ.

The `open → ready → doing` jump is split into two stages so the tech-design gate and the assignee/capacity gate are visible separately (task `3ba96b5e`):

- `code-task-tech-design-check` gates `open → ready`. It only checks the tech design (or explicit waiver). A task with no assignee still advances to `ready` once its tech design is approved.
- `code-task-ready-checks` gates `ready → doing`. After the tech-design stage has moved the task to `ready`, this stage only checks for an assignee and assignee capacity. The tech-design check is no longer performed here.

The comment prefix on each stage is the signal that names which gate is open: `[code-task-tech-design-checklist]` for the tech-design stage, `[code-task-progress-checklist]` for the readiness stage. A blocker comment therefore tells the operator exactly which gate is still open without having to read the task code.

**Stage mapping**

| Code-task stage | Feature-task stage | Difference |
|---|---|---|
| `code-task-tech-design-check` | `ready_checks` (tech-design portion) | New stage (task `3ba96b5e`). Splits the old single `open → doing` jump into `open → ready → doing`. Only checks the tech design (or waiver). Transitions to `ready`. |
| `code-task-ready-checks` | `ready_checks` (assignee + capacity portion) | Tech-design check removed (moved to the preceding stage). Now only checks assignee + capacity. Transitions to `doing`. |
| `verify-delivery` | `verify_delivery` | Shared delivery gate; code tasks have no `specChecksum`, so the spec-drift check is a no-op |
| `feedback_aggregate` | `feedback_aggregate` | Reused unchanged |
| `post_merge` | `post_merge` | Reused unchanged; `archive_done_task_spec()` no-ops when no `**Spec:**` is present |

Progress-checklist comments use `[code-task-tech-design-checklist]` (tech-design gate), `[code-task-progress-checklist]` (assignee/capacity gate), and `[code-task-blocked]` tags (versus `[feature-task-progress-checklist]` and `[feature-task-blocked]`).

**When to use a code task**

Use `taskType: code` when the work:

- produces a PR that should be tracked;
- fixes or changes existing code with no new product capability;
- is too large/risky for direct assignment or code-garden;
- comes from a repo audit finding that is important but not code-garden-safe.

Examples:

- security hardening in an existing service;
- extracting misplaced backend code into the right service;
- database migration/backfill refactors;
- dependency upgrades with behavior or security implications;
- correctness fixes that change observable behavior but do not add a new capability.

Do not use a code task for:

- net-new user/product capability — use `feature`;
- investigation with no implementation PR yet — use `research`;
- tiny one-turn chores that do not need tracking;
- behavior-preserving cleanup that fits code-garden.

**Required task shape**

A code task must include:

- short problem statement;
- source link if created from an audit finding;
- why it is not code-garden-safe, when applicable;
- observable acceptance criteria;
- the standard `**Workstreams**` section used by feature tasks;
- assignee and relevant tags.

A product spec is not required.

**Tech design requirement**

A tech design is required for a code task when the work touches any of these:

- service boundaries or ownership;
- data ownership, migrations, backfills, or deletion risk;
- security posture, auth/authz, secrets, credentials, or external integrations;
- cross-service API contracts;
- substantial internal architecture/refactor decisions;
- runtime/language choices.

The tech design lives at `docs/specs/<slug>-tech-design.md` and is linked from the task via `[tech-design] <path-or-url>`.

Tech designs for code tasks do not require Tom product sign-off by default. Escalate for Tom/Quinn sign-off when the design involves security risk, data-loss risk, user-visible behavior changes, new external credentials, or architecture decisions that need human judgement.

**Audit follow-up ledger**

Repo audit findings should remain traceable in the audit document.

When an audit finding is important but not code-garden-safe:

1. Create the correct task type (`code`, `feature`, or `research`).
2. Link the task from the audit finding line.
3. Add a tech design if required.
4. When the implementation PR lands, update the same audit line with the PR link.

Ledger format:

```md
### [High] Example finding title ➡️ Tracked by task `abcd1234` (`abcd1234-...`)
```

After implementation:

```md
### [High] Example finding title ➡️ Tracked by task `abcd1234` (`abcd1234-...`) ✅ [PR #234](https://github.com/Stoffer-Industries/sindustries/pull/234)
```

If the task is created during the weekly audit, include the task link in the audit PR. If the task is created later, open a tiny docs-only audit-ledger PR to add the task link.

**Completion**

A code task implementation PR should:

- reference the task ID;
- list the task ACs and evidence;
- include validation results;
- update relevant `docs/systems/` docs, or include `[no-system-spec-change] <reason>`;
- update the source audit ledger line if the task came from an audit.

### Implementer capacity gate (feature + code tasks)

Both the feature-task and code-task readiness stages run the same implementer-capacity check (`agents/workflows/feature-task/src/spec_check_ready.rs` — the call sites in `ready_checks` and `code_task_ready_checks`). The gate asks one question: **does this implementer still have room to take on another `doing` task?** The limit is `IMPLEMENTER_DOING_CAPACITY = 2`.

**The counted set.** A task consumes a slot when ALL of these hold:

- its status is `doing`;
- it is assigned to the implementer being checked;
- it is not `blocked` and not `dependencyBlocked`;
- it has **not yet delivered** — see the delivery marker below.

Everything else is ignored. In particular the count does **not** read `attentionOwners`: a `doing` task whose attention head names somebody else still consumes the implementer's slot until it delivers, and reconciling the attention stack cannot move the count at all (task `0d017d05`).

**The delivery marker.** A task counts as *delivered* when one of its comments contains a line starting with `[implementer-prs]` (or its `[rowan-prs]` sibling) **and** that same **line** names a parseable GitHub PR URL. A marker line carrying no PR URL is **not** delivery — the marker records the intent, the URL records the delivery — so the task still consumes a slot. The URL must be on the **marker line** itself: an unrelated PR URL quoted elsewhere in the same comment does **not** make the task delivered, because matching the URL across the whole comment body would fail open and release a capacity slot on a stranger's URL. The marker vocabulary lives in one constant in the crate (`lobster_state.rs::DELIVERY_MARKERS`); one unit test pins that constant against the server's own source (`include_str!` over the delivery-evidence migration SQL) and a second pins the server clause's **line-scoped shape**, so the two copies cannot drift silently. The crate's rule is **stricter** than the server's clause — the server treats a line-start marker as delivery evidence with no URL requirement — so the crate can only ever count **more** tasks against the limit, never fewer. The divergence and its direction are recorded in `docs/specs/feature-task-capacity-gate-doing-count-tech-design.md` §4.5.

**Delivery evidence comes from the detail route.** The Tasks API list route does not project comment bodies, so each candidate needs one detail-route read (`GET /tasks/:id`) before its delivery state is known. That read is bounded to the implementer's own `doing` candidates — never a board scan — so it does not re-create the bulk comment join that task `61a4a22b` measured and PR #1300 removed. A detail read that **fails** counts the candidate as undelivered (a capacity limit must not be released by a transport blip) and raises a warning naming the task id.

**Failure policy.** When the count reaches the limit the gate emits exactly one failure string:

```
Implementer `<name>` already has <n> active task(s) in `doing` (limit 2).
```

The string is byte-stable: only the number moves. The count is also exposed on its own (`implementer_doing_capacity_count`), because the failure string only appears at the limit and the count would otherwise be unobservable below it.

**Where the warning goes.** `LobsterState` has no persisted warning channel, so count-and-warn output is emitted on `stderr` (`eprintln!`, precedent `analytics.rs`). Adding a persisted field would change the lobster-state JSON shape and was out of scope for task `0d017d05`.

**The gate is a start-work gate, so it does not apply to the current task when that task has already delivered.** The capacity question is *"does this implementer still have room to take on another `doing` task?"* — it guards the **start** of implementation work. A task whose implementation work has already landed (a delivery-marker line naming a PR) is not starting new work, so the gate is not evaluated for it at all (`capacity_gate_applies` in `agents/workflows/feature-task/src/spec_check_ready.rs`). This matters because `code-task-verify-delivery` is gated on the readiness stage's `criteriaMet`: with the capacity gate blocking a delivered task, the stage that would confirm the already-merged PR and close the task never runs — the task that fixes the capacity gate was itself blocked by the capacity gate, on a task whose work was already delivered (task `e3a3f373`). Merged-ness stays with `code-task-verify-delivery`; the gate only answers *"is new implementation work starting?"*. If the marker names an **unmerged** PR, verify-delivery blocks the task with an accurate fingerprint instead of the wrong capacity string. The counted set for *other* tasks is unchanged by this rule.

**A stale failure fingerprint is retired on the no-transition path.** When a readiness stage concludes that no transition is needed (the task is already past `ready`), it still clears any `failureFingerprint` left over from an earlier sweep and writes the `[lobster-state]` comment so the latest state carries a null fingerprint (`retire_stale_fingerprint`). The fingerprint is otherwise cleared only by a *successful* transition, so a stale one used to survive forever on that path. The Tasks API's `delivery_evidence_blocks_qa` reads that fingerprint off the latest `[lobster-state]` comment, so a stale fingerprint kept suppressing the `qa_agent` gate row and the QA lane read as dark. The state comment is written only when a fingerprint is actually being retired, so the steady state stays silent.

### Content-task workflow

Content tasks are dispatched by `agents/workflows/content-tasks/`. The dispatcher (`run.py`) discovers every active `taskType: content` task and runs `content-task.lobster.yaml` once per task. The pipeline is Python-driven (no Rust binary) because content work runs in Ivy's workspace rather than the Sindustries repo.

Capacity-gate behaviour: while one content task is in `doing`, additional `ready` content tasks are blocked from auto-promotion until the `doing` one moves. The gate is `ivyCapacityLimit` (default 1) and is enforced inside `capacity_transition.py`.

### Heartbeat responsibilities (all three workflows)

| Agent | Step | What it does |
|---|---|---|
| Quinn | LOBSTER CHECK | Runs `run.py` for each workflow, reports only failures / blocked gates / meaningful transitions |
| Quinn | OPENCLAW HANDOFF | Scans active tasks for `[openclaw-needed]` and posts `[openclaw-done]` after applying |
| Rowan | TASK DISCOVERY | Lists active tasks assigned to Rowan |
| Rowan | TECH DESIGN | Writes `docs/specs/<task-slug>-tech-design.md` and posts `[tech-design]` task comment (when `ready`) |
| Rowan | IMPLEMENTATION | Implements on the worktree branch; `[implementer-prs]` once PRs are open |
| Rowan | PR FEEDBACK | Stays in `acceptance` while addressing `CHANGES_REQUESTED` on the same branch |

---

## Shared workflow contract

The three workflows share the same Rust binary (feature + code). Gate approvals are first-class `TaskApproval` resources and never fall back to comments or description markers. Comments remain durable links, workflow signals, and human-readable audit history only.

### Tag vocabulary (consolidated)

| Tag | Owner | Workflow | Purpose |
|---|---|---|---|
| `[tech-design] <url>` | Rowan | feature, code | Tech design URL |
| `[tech-design-not-required] <reason>` | Rowan | code | Code task with no tech design |
| `[implementer-prs] <url>` | Rowan | feature, code | PRs implementing this task (`[rowan-prs]` legacy alias still accepted) |
| `[openclaw-needed] <reason>` | Rowan | feature, code | Flag a `.openclaw` change for Quinn |
| `[openclaw-done] <summary>` | Quinn | feature, code | `.openclaw` change applied |
| `[system-spec] docs/systems/<file>.md` | Rowan | feature, code | System spec path (legacy convention, not parsed by the lobster) |
| `[no-system-spec-change] <reason>` | Rowan | feature, code | Declares no system doc change needed (legacy convention, not parsed by the lobster) |
| `[spec-resynced] <summary>` | Lobster | feature | Drift resync: `checksum=<sha256>` + `driftFingerprint=<sha256>` |
| `[feature-task-progress-checklist] ...` | Lobster | feature | Gate failure fingerprint; pre-merge AC text failures also land here |
| `[code-task-progress-checklist] ...` | Lobster | code | Gate failure fingerprint (assignee + capacity gate) |
| `[code-task-tech-design-checklist] ...` | Lobster | code | Gate failure fingerprint (tech-design gate, task `3ba96b5e`) |
| `[feature-task-blocked] ...` | Lobster | feature | Block reason while in `ready` / `doing` / `acceptance` |
| `[code-task-blocked] ...` | Lobster | code | Block reason while in `ready` / `doing` / `acceptance` |
| `[lobster-state] { ... }` | Lobster | all | Reconciler state — `version`, `last_orchestrated_at`, gate outcomes, `workflow` |
| `[scope-add] <summary>` | Quinn / Tom | feature | Document a scope change after spec approval (used in factory-v2 grandfathering) |

`blocked` is not a separate workflow status — it is an annotation in the lobster state comment that explains why the transition is being held. The task record `status` remains `ready` / `doing` / `acceptance`; only the lobster state carries the blocking reason.

### PR convention — docs-only follow-up PRs

When a follow-up PR is opened after the task's delivery PR and intentionally carries no `- [x] AC<N>` lines (system-spec ADRs, ADR corrections, runbook updates, audit-ledger PRs), apply the `docs-only` label at PR-open time. The label exempts the PR from the lobster's `verify_delivery` AC-checkbox and AC-text-match checks; review-state and merge-status checks still apply. The label is opt-in — a delivery PR must still carry its own AC checkboxes. Without the label, a docs-only follow-up PR becomes the "latest" PR by number and the lobster fires a structural false-positive (`PR … does not show checked acceptance criteria in its body`), blocking the task from advancing to `acceptance` even after Ash's `qa_agent` approval has landed. Implemented by task `d1ea4812` (PR #<docs-only-PR>).

### Structured approval and authentication contract

`TaskApproval` is the only source of truth for `spec`, `tech_design`, and `qa` gates. Missing or revoked rows fail closed. Legacy `[tech-design-approved] true` and `[qa-ac-verified] true` comments remain historical data only. One narrow human-write projection is supported for feature specs: the feature-task runner reconciles the exact checked marker `- [x] **Approved by Tom**` from `brain/tasks/specs/open/*.md` into the uniquely linked task's structured `spec` row through the authenticated API. The checkbox never satisfies the gate by itself; unchecked/ambiguous/inaccessible inputs and revoked rows do not write, and the API row remains authoritative. Bookmark, `tech_design`, and `qa` semantics are unchanged.

Browser approval writes require a Clerk session token (task `ddd2f57d`, tech design `docs/specs/mission-control-tasks-clerk-auth-tech-design.md`):

- `GET /api/v1/auth/session` resolves the current principal from the presented credential and returns only `{ actor, displayName, approvalTypes }` — no token or profile leakage.
- The legacy `POST /api/v1/auth/session` (password login) and `DELETE /api/v1/auth/session` (cookie logout) paths are **retired** and answer `404`. The password-backed browser session was a second human identity system alongside the service-credential store; Clerk is now the single browser identity source of truth. The `ApprovalSession` Prisma model is left in place but inert, pending a separate cleanup task.
- Browser requests present `Authorization: Bearer <Clerk session JWT>`. The server verifies signature, expiry, issuer and authorized party, then resolves the verified `sub` through the server-side allowlist `TASKS_API_CLERK_AUTHORIZED_USERS`. An authenticated subject that is not allowlisted is refused with `403 AUTH_FORBIDDEN`; a missing, malformed, expired, wrong-issuer or wrong-party token is refused with `401 AUTH_REQUIRED`.
- Product access is a **server-side allowlist keyed by Clerk's immutable user ID**, never by email. Email is metadata, not an authorization key.

Agent writes use `Authorization: Bearer <service-token>` with a separately scoped credential. The server derives actor and authorization; clients cannot submit `owner`. Initial policy is Tom → `spec`/`qa`, Quinn → `tech_design`. Service credentials are matched **first**, byte-for-byte unchanged from the pre-Clerk behaviour, so every existing agent/automation call keeps working without a new flag (AC6).

Approval POST/DELETE and their ordinary audit comment execute in one Prisma transaction. A real transition creates exactly one comment (`Approval <type> approved|revoked by <actor>.`); identical POST and absent/already-revoked DELETE are no-ops with no duplicate history. Archived and `done` tasks are immutable.

**The `qa_agent` human override is a separate pair of routes, not a widening of this one.** `POST /tasks/:id/approvals/qa_agent/override-requests` accepts a browser Clerk session and requires the principal to be exactly Tom — every other human and every service credential gets `403 QA_OVERRIDE_FORBIDDEN` — and takes only a reason (required, trimmed, max 1,000 characters). `POST /tasks/:id/approvals/qa_agent/override-requests/:requestId/fulfill` is restricted to the `feature_task_lobster` service identity and carries the three pins the workflow read from the live PR. `POST /tasks/:id/approvals` itself is unchanged: a `qa_agent` grant there still requires an attestation and still refuses a bare human write with `409 QA_EVIDENCE_GATE_BLOCKED`.

### Authentication boundary (task `0719a8e3`, extended by task `ddd2f57d`)

Every request on the tasks-api domain surface — **reads as well as writes** — requires a credential. As of task `ddd2f57d` the previously-open GET endpoints are gated too, because the apps now have live public URLs and an unauthenticated visitor must not be able to read or mutate task data (AC1). The pre-Clerk posture was "GET endpoints stay open so the Tasks UI and agent task queue keep reading without friction"; that is no longer acceptable on a public URL.

Two credential kinds are accepted by the single authenticator in `services/tasks-api/src/middleware/authenticate.ts`:

1. **Service credential** — a constant-time comparison against the shared `TASKS_API_APPROVAL_SERVICE_CREDENTIALS` env var. Unchanged behaviour, unchanged actor, unchanged approval grants. Agents and automations keep working exactly as before (AC6).
2. **Clerk session token** — verified as a Clerk session JWT (signature, expiry/not-before, issuer, authorized party), then the verified `sub` is resolved through the `TASKS_API_CLERK_AUTHORIZED_USERS` allowlist to an actor.

The middleware sets `req.user = { actor, kind }` on success (`kind` is `service` or `clerk_session`) and returns `401 AUTH_REQUIRED` on a missing/malformed/expired/wrong-party credential or `403 AUTH_FORBIDDEN` for a valid Clerk token whose subject is not allowlisted. `/health` and CORS `OPTIONS` stay public. `services/tasks-api/src/middleware/requireAuth.ts` and `approvalAuth.ts` both delegate to the shared authenticator, so approval routes never verify a credential twice or drift from the domain routes.

Gated surfaces (mounted ahead of every router in `app.ts`):

- every method under `/api/v1/tasks/**`
- every method under `/api/v1/tags/**`
- `/api/v1/task-types/**/required-approvals`
- every method under `/api/v1/feature-task-analytics/**`
- authenticated `GET /api/v1/auth/session`

Comment author is derived from the authenticated actor (task `0719a8e3` AC2). A body-supplied `author` field on `POST /tasks/:id/comments` is rejected with `403 COMMENT_AUTHOR_FORBIDDEN` when it disagrees with the authenticated actor; matching it is accepted (and ignored otherwise). This makes impersonation impossible: even a request with `author: "Quinn"` is persisted as the authenticated actor, never the body-supplied value.

The content-scheduler `x-actor` header is kept as a backwards-compatible audit-trail signal (Phase 1). When set, the API logs a warning if the header disagrees with the authenticated actor and uses the authenticated actor as authoritative. Phase 2 (cloud auth, task `206927ed`) will drop the header entirely.

Per-agent service credentials — agent-owned callers use the shared Tasks API resolver so the authenticated runtime actor is preserved:

| Env var | Actor (derived) | Used by |
|---|---|---|
| `<AGENT>_TASKS_API_APPROVAL_TOKEN` | Current agent | Agent-owned Tasks API mutations, including content-task workflow transitions |
| `TASKS_API_APPROVAL_TOKEN` | `Quinn` | Generic fallback for callers without an identifiable agent; Quinn-only `tech_design` gate |
| `BOOKMARK_LOBSTER_TOKEN` | `bookmark_lobster` | `agents/workflows/bookmarks/scripts/lobster_create_tasks_from_proposals.py` |
| `FEATURE_TASK_LOBSTER_TOKEN` | `feature_task_lobster` | `agents/workflows/feature-task/src/api_client.rs` (`add_comment`), `agents/workflows/feature-task/src/analytics.rs` |

When both `TASKS_API_CLERK_AUTHORIZED_USERS` and `TASKS_API_APPROVAL_SERVICE_CREDENTIALS` are empty the API refuses every domain request with `401 AUTH_REQUIRED`. Local dev must provision at least one Clerk allowlist row or service credential — see `services/tasks-api/test/mutationAuthIntegration.test.ts` for the contract. Quinn provisions the relevant per-agent tokens in `~/.openclaw/.env` and the agent env files; each agent only learns its own token.

---

## `.openclaw` boundary

The `.openclaw/` directory is outside this repo. Any required `.openclaw` change is flagged from the primary repo via `[openclaw-needed]` and applied by Quinn. Rowan must not edit `.openclaw/` files directly; doing so violates the documented permission boundary.

---

## Spec Checksum Safeguards (factory-v2 last grandfathered edit)

After a structured `spec` approval is granted, the task record stores `specChecksum` (sha256 of the canonical AC JSON with sorted keys). The brain spec remains the AC source of truth in `open`; the task description is the source of truth in every later status. The open brain-spec checkbox is an authenticated write surface into the API, not a second gate source. Markdown markers may also be manipulated by the drift-resync compatibility machinery, but only the resulting `TaskApproval` row grants the spec gate.

### Fluid AC lifecycle state machine

The lobster's approval-marker parsing and reconciliation live in `agents/workflows/feature-task/src/product_spec_parsing.rs` and `agents/workflows/feature-task/src/brain_spec_reconcile.rs`. It recognises three states for the `**Approved by Tom**` marker in the task description:

| Marker | Drift present? | Outcome |
|---|---|---|
| `[x]` (checked) | No | Stage passes |
| `[x]` (checked) | Yes + matching `[spec-resynced]` already present | Stage passes (checksum has been reset for this drift episode) |
| `[x]` (checked) | Yes + Lobster previously unchecked this drift episode | Lobster resyncs the brain spec AC section from the task description, resets `specChecksum`, posts `[spec-resynced]`, and stage passes on the next evaluation |
| `[x]` (checked) | Yes + no current resync record | Lobster unchecks the marker via PATCH, posts a `[feature-task-progress-checklist]` comment listing the drift, and blocks |
| `[ ]` (unchecked) | (drift recorded earlier) | Block waiting on Tom to re-check `**Approved by Tom**` on the new spec |
| Absent (legacy tasks) | Yes | Legacy hard block with `write a new spec` message |

`open` status always uses the brain spec ACs as source of truth. The open → ready approval gate requires an approved structured `spec` row. Checked markdown in the brain spec or task description cannot satisfy it. Drift marker compatibility machinery only runs for later-state resync bookkeeping.

### Tasks API writes under the fluid lifecycle

| Surface | Behaviour |
|---|---|
| `PATCH /tasks/:id` with `description` change | Drift guard fires UNLESS the description change is marker-only (the `**Approved by Tom**` line toggling checked → unchecked). The marker-only exception lives in `services/tasks-api/src/routes/tasks/_spec.ts` (`descriptionsDifferOnlyByApprovalMarker`); bundling any AC text change with the marker toggle still returns `409 SPEC_CHECKSUM_MISMATCH`. An actual AC change also revokes the structured `spec` approval in the same transaction and records an audit comment, so the legacy marker and structured gate cannot diverge. |
| `POST /tasks/:id/comments` | Drift-tolerant. Comments are meta-discussion, not scope changes; the lobster must be able to post `[feature-task-progress-checklist]`, `[spec-resynced]`, `[qa-ac-verified]` even when ACs have drifted. |
| Status changes / dependency adds / tag edits / AC-free PATCH writes | No drift re-check; succeed even if ACs have drifted. |

### Lobster resync contract

After Lobster has detected drift on a non-`open` task, it unchecks `**Approved by Tom**` and records that it has acted on the current drift episode. When Tom re-checks `**Approved by Tom**`, Lobster owns the resync:

1. Resolve the task's `**Spec:** <path>` and allow only Markdown files under `brain/`. Acceptable subtrees today are `brain/bookmarks/specs/*.md` and the chat-spec lifecycle dirs (`brain/tasks/specs/open/`, `brain/tasks/specs/in-progress/`, `brain/tasks/specs/done/`); top-level files directly under `brain/tasks/specs/` are only tolerated when the spec predates the lifecycle rollout and Quinn has explicitly approved a grace period.
2. Read the current task description ACs and rewrite only the brain spec's `Acceptance Criteria` section. The `**Approved by Tom**` marker is stripped from the AC list before writing — it belongs in the task description only and must not appear as a spec AC.
3. Reset `specChecksum` to the checksum of the current task ACs. Lobster clears `specChecksum` to `null` first, then sets the new sha256. The Tasks API `SPEC_CHECKSUM_LOCKED` guard allows null (a deliberate clear) but still rejects any non-null value that differs from the stored checksum, keeping the lock intact outside the resync path.
4. Post `[spec-resynced] <summary>` with `checksum=<sha256>` and `driftFingerprint=<sha256>` fields.
5. Clear the drift-unchecked state so a later drift episode starts the marker cycle again.

A `[spec-resynced]` comment is trusted only when both bindings match the current drift episode and stored checksum. Older unbound comments remain visible for audit but do not clear future drift.

### Source-of-truth handling

- `open` status: brain spec ACs win. Structured `spec` approval is required; legacy marker state is ignored by the gate. Drift against the stored checksum is treated as a blocker.
- `ready`, `doing`, `acceptance`, `done`: task description wins. Lobster reflects drift via the marker, then resyncs the brain spec to match after Tom re-checks approval.

### Spec folder lifecycle

Feature specs use a forward-only file lifecycle under `brain/tasks/specs/`:

- `brain/tasks/specs/open/` — new chat-created feature specs awaiting Tom's structured `spec` approval. New templates do not add an approval marker.
- `brain/tasks/specs/in-progress/` — approved specs attached to active feature work. On each `spec-check` run, the Rust lobster bootstraps `open/`, `in-progress/`, and `done/`, then fails loudly if any other direct subdirectory exists under `brain/tasks/specs/`. When a chat spec in `open/` is checked as approved, the lobster moves it to `in-progress/` and patches the task `**Spec:**` line. The move is idempotent; unchecked specs already in `in-progress/` are never moved back.
- `brain/tasks/specs/done/` — specs for completed feature tasks. After `post-merge` transitions a task to `done`, the lobster moves its spec from `in-progress/` to `done/` and patches the task `**Spec:**` line. Specs already in `done/` stay there even if a task later reopens.

### Spec archival: triggers, retries, and failure semantics

The archival of `brain/tasks/specs/in-progress/<slug>.md` → `brain/tasks/specs/done/<slug>.md` runs on **two triggers** so a single broken run cannot leave a task wedged at `(done, in-progress)`:

1. **Done transition (primary trigger).** Every code path that takes a feature task from `open`/`doing`/`acceptance` to `done` invokes the archive helper. Today that is `post-merge` (`agents/workflows/feature-task/src/post_merge.rs` → `agents/workflows/feature-task/src/brain_spec_lifecycle.rs:archive_done_task_spec`); the helper is idempotent and rewrites the task `**Spec:**` line in the same pass.
2. **Reconciliation sweep (safety net).** A new CLI subcommand `archive-done-task-specs-sweep` (same Rust binary) walks every `status=done` task and retries the archive for any task whose `**Spec:**` line still points under `brain/tasks/specs/in-progress/`. Output is one summary envelope:
   ```
   archive_sweep_summary: scanned=<n> moved=<n> already=<n> retryable=<n> conflict=<n> not_applicable=<n>
   ```
   The sweep is exposed as a standalone CLI rather than wired into `feature-task.lobster.yaml` so Quinn (or a cron) can invoke it on demand after filesystem events; the helper itself is the same pure function the done transition uses, so behaviour is identical.

**Filesystem access failures vs workflow failures.** The two failure classes produce different, deliberate surfaces and are never confused:

- **Filesystem / permission / disk errors** (`fs::rename` fails, destination directory cannot be created, source unreadable): the helper returns `ArchiveOutcome::Retryable` with `from`/`to`/`reason`. The lobster posts a `[spec-archive-retryable]` task comment, sets `lobster_state.failure_fingerprint` to a stable hash of `(task_id, from_rel, error_kind)`, and marks Quinn as an attention owner. **The task is not reverted from `done`.** The next reconciliation sweep retries automatically; an operator must resolve the underlying filesystem issue to clear.
- **Workflow / parse / plan failures** (`**Spec:**` line is multi-line or otherwise unparseable, destination exists with different content): the helper returns `ArchiveOutcome::Conflict` (destination-mismatch) or `ArchiveOutcome::NotApplicable` with `UnparseableSpecLine`. The lobster posts `[spec-archive-conflict]` with both `from` and `to` paths and an `action:` line; the sweep will not retry conflict cases until a human resolves the content mismatch. Unparseable Spec lines are surfaced as an explicit failure rather than silently skipped, so the legacy "inline annotation silently unparsed" mode is gone.

**Inline-annotated Spec references.** The Spec-line parser tolerates a single trailing inline annotation in `(...)`, `[...]`, or `` `...` `` form, plus trailing punctuation (`,`, `.`, `;`) and optional backtick wrapping of the path. The strict path component is captured; the annotation is preserved across description rewrites by re-attaching it after the new path. Exotic multi-line / nested-paren / whitespace-in-path forms are rejected and surface as `UnparseableSpecLine` for human review — the parser does not silently skip.

Lives in:
- `agents/workflows/feature-task/src/brain_spec_reconcile.rs` — `archive_task_spec_for_done_task` pure archive decision
- `agents/workflows/feature-task/src/brain_spec_lifecycle.rs` — `apply_archive_outcome` orchestration and `archive_done_task_specs_sweep` reconciliation sweep
- `agents/workflows/feature-task/src/product_spec_parsing.rs` — `parse_product_spec_ref` and `extract_spec_path_from_line` tolerant parser
- `agents/workflows/feature-task/WORKFLOW.md` — clippy gate remains the local quality bar; this change preserves the existing `cargo clippy --all-targets -- -D warnings` baseline

Bookmark specs stay in `brain/bookmarks/specs/` through approval. The bookmark approval handler only toggles the file checkbox to `- [x] **Approved by Tom**`; it does not move the file. When the bookmark workflow creates or links a task from an approved bookmark spec, it moves that spec to `brain/tasks/specs/in-progress/<same-filename>.md` and creates/repairs the task `**Spec:**` line to point at the destination. From that point onward, the feature-task lifecycle treats bookmark-origin specs the same as chat-origin specs.

The task description `**Spec:**` line is the authoritative pointer for `spec-check`; every move is paired with a best-effort idempotent description patch so the next lobster run reads the new path without fallback scanning.

Lives in:
- `services/tasks-api/prisma/schema.prisma` — `specChecksum` field on tasks
- `services/tasks-api/src/routes/tasks/_spec.ts` — canonical AC checksum, marker-only exception (`descriptionsDifferOnlyByApprovalMarker`), `descriptionWithSpecDriftApprovalState`
- `services/tasks-api/src/routes/tasks.ts` — write-side validation at the PATCH call site; comments endpoint intentionally drift-tolerant
- `agents/workflows/feature-task/src/brain_spec_lifecycle.rs` — `block_on_spec_drift_fluid`, safe brain spec rewrite, checksum reset, and resync orchestration
- `agents/workflows/feature-task/src/product_spec_parsing.rs` — approval marker helpers and fingerprint-bound `[spec-resynced]` handling

### Error message

The `409 SPEC_CHECKSUM_MISMATCH` response names the task id, the stored `specChecksum`, and the current recomputed checksum. Outside the Lobster resync path, callers should treat this as scope drift and wait for Tom re-approval rather than hand-editing ACs. The Lobster resync path is the exception: it rewrites the brain spec and advances the stored checksum only after Tom re-checks `**Approved by Tom**`.

---

## Cron behaviour

- **Cron prompt:** `agents/crons/prompts/feature-task-workflow.md` (and parallel cron prompts for code-task + content-task workflows)
- **Schedule:** runs on Quinn heartbeat tick (every 30 min) via each workflow's `run.py`
- **Idempotency:** the reconciler pattern means reruns are safe — `[lobster-state]` carries the last orchestration timestamp and outcome
- **No `wait_for`:** the workflow must not block; gates are evaluated against current GitHub / Tasks API state, then the lobster writes the next state or no-ops

---

## Common failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `ready → doing` blocked | Missing structured `tech_design` approval or `specChecksum` drift | Quinn grants `tech_design` through the authenticated API; for drift, follow the resync path |
| `attentionOwners` PATCH silently drops a co-owner | Caller used `--attention-owners <name>` without re-listing siblings — the API treats the field as full-replacement | Use `remove_self_from_attention_owners(uuid, name)` (or its `add_self_to_attention_owners` mirror); both helpers do a GET → mutate → PATCH round-trip |
| Heartbeat reports no tasks even though you "paged" someone | Either no `--attention-owner <Name>` flag was set on the run, or the page was set under a slightly different name (free-text field, case-insensitive exact match required) | Re-run with `--attention-owner Quinn` (exact match); double-check spelling in the original PATCH |
| `[openclaw-needed]` never resolved | Quinn missed the heartbeat step | Quinn scans active tasks on the next heartbeat tick |
| Spec checksum mismatch | ACs edited after spec approval | Hits `PATCH /tasks/:id` when the description ACs change. Treat as spec drift: Lobster unchecks `**Approved by Tom**`, waits for Tom to re-check, then performs the resync path. Comments are drift-tolerant and remain usable for progress/checklist/resync signals. |
| Spec lifecycle layout failure | Unexpected direct subdirectory under `brain/tasks/specs/` | Remove or migrate the unexpected subdir so only `open/`, `in-progress/`, and `done/` remain. The lobster creates missing expected dirs automatically. |
| Stale `**Spec:**` line after a move | Prior run moved a spec but failed before patching the task description | Re-run the relevant lobster stage; move helpers treat destination-present/source-absent as idempotent and repair the task `**Spec:**` path. |
| `PATCH` succeeds despite stale ACs | Other event types (status change, dependency add, tag edit) don't re-check the checksum | Pass the updated `description` through `PATCH /tasks/:id` first so the drift check fires there. |
| CI green but PR not merged | Reviewer has not approved | Wait for `APPROVED` review state; Lobster will not mark `done` until GitHub merge is recorded |
| Task bounced to `doing` from `acceptance` | (legacy — the post-merge QA bounce path was removed; AC text mismatches now block at the doing → acceptance gate before merge instead) | n/a |
| `doing → acceptance` blocked on AC text | Open PR body is missing an AC, has altered AC text, or lacks a valid evidence annotation `(testID|not tested|not code|pr)` | Update the PR body so every task AC appears verbatim with evidence; `[feature-task-progress-checklist]` comment lists the specific failures |
| `acceptance → done` blocked on structured QA approval | Tom has not signed off | Tom grants `qa` in the Tasks UI after verifying ACs on staging |
| `400 INVALID_TASK_ID` on `GET` / `PATCH` / `DELETE /tasks/:id` or `POST /tasks/:id/comments` | Path id is not a full 36-char UUID | Pass full UUIDs from `data[].id` in `/api/v1/tasks?…` responses; the 8-char lobster prefix is display-only |

---

## Key files

| File | Role |
|---|---|
| `services/tasks-api/prisma/schema.prisma` | Tasks API persistence — `Task`, `TaskComment`, `TaskDependency`, `TaskTag`; `specChecksum`, `taskType` |
| `services/tasks-api/src/routes/tasks.ts` | REST routes (`/tasks`, `/tasks/:id`, `/tags`, `/health`) |
| `services/tasks-api/src/routes/tasks/_summary.ts` | The bounded list projection for `GET /tasks` — the exact fields a board row renders |
| `services/tasks-api/src/routes/tasks/_etag.ts` | Weak-ETag construction and RFC 9110 weak `If-None-Match` comparison for the list route |
| `services/tasks-api/prisma/migrations/*_add_task_list_revision/`, `.../*_add_tag_list_revision_trigger/` | The `TaskListRevision` singleton row and the statement-level triggers that advance it (`Task`, `TaskTag`, `Tag`) |
| `services/tasks-api/scripts/measure-list-egress.mjs` | The seeded, repeatable before/after egress measurement harness (`npm run measure:list-egress`) |
| `services/tasks-api/src/routes/tasks/_spec.ts` | Canonical AC checksum, marker-only exception (`descriptionsDifferOnlyByApprovalMarker`), drift detection |
| `services/tasks-api/src/routes/tasks/_workstreams.ts` | The narrow Workstream `Branch:`/`PR:` parser and writer behind `PATCH /tasks/:id/workstreams` |
| `services/tasks-api/src/app.ts` | App wiring (middleware, CORS, route mounting) |
| `agents/workflows/feature-task/src/main.rs` | Rust CLI dispatch and shared crate types; gate, reconciliation, archive, and resync behavior lives in focused sibling modules |
| `agents/workflows/feature-task/Cargo.toml` | Crate manifest, deps (`serde`, `serde_json`, `ureq`, `clap`, `toml`) |
| `agents/workflows/feature-task/feature-task.lobster.yaml` | Feature-task Lobster pipeline |
| `agents/workflows/feature-task/code-task.lobster.yaml` | Code-task Lobster pipeline (subset of feature-task commands) |
| `agents/workflows/feature-task/run.py` | Feature-task dispatcher — discovers active `feature` + `code` tasks and runs the right Lobster YAML per task |
| `agents/workflows/content-tasks/run.py` | Content-task dispatcher — discovers active `content` tasks and runs the content-task Lobster YAML |
| `agents/workflows/content-tasks/content-task.lobster.yaml` | Content-task Lobster pipeline (Python-driven) |
| `agents/crons/prompts/feature-task-workflow.md` | Cron prompt for the feature-task dispatcher |
| `agents/skills/dev/tech-design/SKILL.md` | Authoring guide for tech designs |
| `agents/skills/dev/system-spec/SKILL.md` | Authoring guide for system specs (this file is one) |
| `agents/skills/dev/pr-open/SKILL.md` | Canonical PR body template (`## System Spec` section, AC evidence format) |
| `agents/skills/ops/tasks-api/tasks_api_client.py` | Agent CLI wrapper for the Tasks API |
| `docs/specs/<task-slug>-tech-design.md` | Per-task tech design, branch URL recorded as `[tech-design]` task comment |
| `docs/systems/<system>.md` | Per-system spec; committed on the implementation branch and declared in the PR body's `## System Spec` section |

---

## Key scripts / commands

| Command | Stage | Notes |
|---|---|---|
| `cargo run -- load-task` | any | Fetch + normalize a single feature or code task |
| `cargo run -- spec-check` | `ready` gate | Product spec link + Tom approval + specChecksum verification |
| `cargo run -- ready-checks` | `ready` gate | Tech design gate + spec drift |
| `cargo run -- verify-delivery` | `doing` gate | PR list + CI status + AC checklist presence |
| `cargo run -- feedback-aggregate` | `acceptance` gate | Aggregates `CHANGES_REQUESTED` feedback to Rowan |
| `cargo run -- post-merge` | `done` gate | Verifies all PRs merged + post-merge CI green + system spec |
| `agents/workflows/feature-task/run.py` | dispatcher | One-tick invocation: discovers active `feature` and `code` tasks and runs the Lobster pipeline per task |
| `agents/workflows/content-tasks/run.py` | dispatcher | One-tick invocation: discovers active `content` tasks and runs the content-task Lobster pipeline per task |

### Terminal invocation

Run the normal dispatcher, which discovers active `feature` and `code` tasks and invokes the right Lobster YAML once per task:

```bash
cd /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries
TASKS_API_BASE_URL=http://localhost:4001/api/v1 \
  agents/workflows/feature-task/run.py --dry-run
```

Run one specific feature-task Lobster pipeline directly. The `lobster` CLI is installed globally via npm, so it is normally already on your shell `PATH` (check with `command -v lobster`). If it isn't, prepend your global npm bin directory instead (`export PATH="$(npm prefix -g)/bin:$PATH"` — `/opt/homebrew/bin` on this machine):

```bash
cd /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries
export PATH="$(npm prefix -g)/bin:$PATH"
lobster run --mode tool agents/workflows/feature-task/feature-task.lobster.yaml \
  --args-json '{"taskId":"TASK_ID_HERE","tasksApiBaseUrl":"http://localhost:4001/api/v1","sindustriesRepo":"/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries","workspaceRoot":"/Users/quinnstoffer/.openclaw/workspace","dryRun":true}'
```

Swap `feature-task.lobster.yaml` for `code-task.lobster.yaml` when manually targeting a `taskType: code` task. Swap `agents/workflows/feature-task/run.py` for `agents/workflows/content-tasks/run.py` when manually targeting a `taskType: content` task. Set `"dryRun":false` only when you want the run to write task status/comments.

Dry runs still return the gate result on stdout. Checklist-style blockers appear in the JSON envelope's `failures` array and `actionTaken` field, but dry runs do **not** post the `[feature-task-progress-checklist]` task comment. Non-dry runs both return the same failure envelope and write the task comment when the failure fingerprint is new.

For a readable terminal checklist across every active feature/code task, use a temporary formatter script rather than a fragile one-line Python command:

```bash
cd /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries
export PATH="$(npm prefix -g)/bin:$PATH"

cat > /tmp/feature_factory_format.py <<'PY'
import json, sys

data = json.load(sys.stdin)
print(f"Feature factory dry-run: {data.get('count', 0)} task(s)")

for result in data.get('results', []):
    env = result.get('envelope') or {}
    outputs = env.get('output') or []
    final = outputs[-1] if outputs else {}
    task = final.get('task') or {}
    failures = final.get('failures') or []

    title = task.get('title') or '(title unavailable)'
    status = task.get('status') or '?'
    action = final.get('actionTaken') or '?'
    icon = '✅' if not failures and final.get('criteriaMet') else '⚠️'

    print(f"\n{icon} {title}")
    print(f"   {result.get('taskId')} · status={status} · action={action}")

    if failures:
        print('   Missing / blocked:')
        for failure in failures:
            print(f"   - {failure}")
    else:
        print('   No checklist blockers.')
PY

TASKS_API_BASE_URL=http://localhost:4001/api/v1 \
  python3 agents/workflows/feature-task/run.py --dry-run 2>/dev/null \
  | python3 /tmp/feature_factory_format.py
```

---

## Related specs, tasks, and PRs

### Specs

- `docs/specs/feature-factory-v2-tech-design.md` — factory-v2 tech design (system spec's reference implementation)
- `brain/bookmarks/specs/feature-factory-v2-2026-06-04.md` — factory-v2 product spec
- `docs/specs/code-task-lobster-extension-tech-design.md` — code-task workflow tech design
- `docs/specs/spec-resync-fluid-ac-lifecycle-tech-design.md` — fluid AC lifecycle tech design
- `docs/systems/agent-orchestration.md` — wider agent map
- `docs/systems/bookmark-workflow.md` — bookmark-driven spec intake (parallel pipeline)
- `docs/systems/content-factory.md` — content factory context
- `docs/specs/tasks-one-pager.md` — high-level summary of the task system
- `apps/tasks/SPEC.md` — Tasks app behavioural spec and e2e coverage map

### Tasks / PRs

- Task `ba116063-382a-446c-ab91-c01b60d9a7c3` — Lobster worktree cleanup after merge (PR #208): the source of the post-merge worktree cleanup step in the feature-task `done` section above
- Task `a5a4ed8f-e7c4-4b6c-8ac9-bb962211ac44` — spec folder lifecycle and bookmark/feature lobster sync
- Task `b2ab54db` — fluid AC lifecycle (drift re-approval flow)
- Task `f77b7a60-225c-445c-b3d9-042e38a86cde` — initial implementation of the code-task lobster extension (PR #276)
- Task `f520c396-9664-4210-b149-180371dc8a53` — GymTrack Agent-Powered Workouts (PR #285, PR #296): planned_workouts schema + HMAC-signed agent endpoints for workout history + per-exercise progression. MVP behaviour in `apps/gymtrack/SPEC.md`; agent-specific schema/endpoints in the PR #285 + #296 migrations.
- Task `f170e344-ea5f-4443-bebb-035948686fc1` — Post-Merge Feature Factory Analytics (tech design approved, impl pending capacity): analytics row writes at post-merge for the factory flow dashboard.
- PR #145 — first-class `taskType` field on tasks (the foundation of routing)
- PR #259 — system spec gate moved from `[system-spec]` task comment to `## System Spec` PR body section (shipped 2026-07-19)
- PR #296 — surfaced two gaps in the `## System Spec` gate: the regex matched an incidental doc mention as a declaration, and the gate had no equivalent check for `apps/*/SPEC.md`
- Removed the `## System Spec` PR-body gate entirely (2026-07-26, Tom: "docs are too vague to enforce with checks/code") rather than patching the regex — `verify_delivery` no longer reads or blocks on this section; it is reviewer-judgment only going forward
- PR #271 — `400 INVALID_TASK_ID` on malformed path UUIDs (`get`/`patch`/`delete`/`POST /comments`), shipped 2026-07-21
- Task `e2aba106-e1f6-4faf-ad81-3e5bec1b4574` — Remove legacy task-description approval marker, shipped as a 4-PR sequence: WS0 (structured `TaskApproval` foundation), PR #420 (WS1: Tasks API description-handling freeze — auto-uncheck removed), PR #422 (WS2: lobster-side cleanup — `ApprovalMarker` enum dropped, `product_spec_approved_by_tom` renamed to `brain_spec_approved_by_tom`, 410-line deletion), and PR #423 (WS3: regression guard `scripts/check-no-legacy-approval-marker.mjs`, full system doc at `docs/systems/approvals.md`, AC4 bookmark-workflow structural assertion). The legacy task-description checkbox is no longer preserved, auto-unchecked, or rewritten by any code path. Brain-spec and bookmark-spec file-level checkboxes remain governed by the workflow bridges documented in `docs/systems/approvals.md`.


## Research tasks — the action rule and the `[research-verdict]` closing convention

A `research` task carries **no approval gates** (`research: []` above) and is
dispatched by **no** lobster workflow. It is not implementation work, so there is no
delivery PR: it closes on a **deliverable plus a verdict**.

**The action rule.** The task queue (`agents/skills/ops/tasks-api/scripts/agent_task_queue.py`)
classifies a research task with an explicit rule rather than letting it fall through
to the terminal branch, and the reason string names the closing action:

- no verdict yet → `ACTIONABLE` — *"research task has no [research-verdict] comment:
  produce the deliverable named in the task description (research convention:
  brain/research/<slug>.md), post a [research-verdict] comment naming the deliverable
  and the ACs answered, then set status to done (observed path: open -> done in one
  PATCH, no ladder)"*;
- verdict posted → `ACTIONABLE` — *"research verdict is posted; close the task by
  setting status to done (observed path: open -> done in one PATCH, no ladder)"*;
- verdict not visible from this path → `ACTIONABLE` — *"research task: if a
  [research-verdict] comment is posted, close it by setting status to done; otherwise
  produce the deliverable named in the task description (research convention:
  brain/research/<slug>.md), post a [research-verdict] comment naming the deliverable
  and the ACs answered, then set status to done (observed path: open -> done in one
  PATCH, no ladder)"*.

  The compact projection ships no `hasResearchVerdict` fact yet (follow-up task
  `b1316ee5-3645-4171-a10d-a4592402ec00`), so on that path the queue cannot tell
  whether a verdict is posted. It says so rather than asserting that the verdict is
  missing. The detail route reads the comment thread and stays precise.

- **verdict posted AND the row still carries open acceptance criteria** → `ACTIONABLE`
  — *"research verdict is posted but AC5, AC6 are still open: advance the task against
  the remaining acceptance criteria instead of closing it (a verdict closes the
  research phase only, not the remaining criteria)"*.

  **The close-vs-advance decision reads the task's own acceptance criteria**, not the
  presence of a comment. The source of truth is the `- [ ]` / `- [x]` checklist in the
  task description (`_ac_labels`), the same reader the merged-delivery branch uses. A
  verdict answers the RESEARCH phase only; it does not close a row that still owes
  acceptance criteria. Before this rule the queue offered exactly one action on such a
  row — "close it by setting status to done" — so the only routed action was to
  auto-close a row with criteria outstanding (live row `4ed6d681`, whose
  `[research-verdict]` closed AC1–AC4 while AC5 and AC6 stayed open). A row with no
  acceptance criteria keeps the existing close path unchanged (task `59cd9780`).

The closing path is observed, not asserted: on 2026-12-22 a live research task moved
`open` → `done` in one PATCH, with no ladder (observation task
`0978d20d-d471-4c5b-9344-951f572b3c1b`).

**What an agent must produce to close a research task**

1. The deliverable named in the task description (research convention:
   `brain/research/<slug>.md`).
2. A task comment whose first line is `[research-verdict] <one-line verdict>` naming
   the deliverable and the ACs it answered.
3. The status moved to `done`.

**`UNCLASSIFIED`.** A task type with no action rule is classified `UNCLASSIFIED` —
never `WAITING_EXTERNAL` — so an unowned task type is visibly unowned. It is never
actionable and never a `topCandidate`; the queue JSON carries `classificationCounts`,
`unclassifiedCount` and an `unclassified` list. `content` tasks are excluded: they
are owned by the content-task lobster, not unowned. (Task `89e43146`.)


## Task-detail hydration: compact projection by default

Fleet task reads have two routes. `GET /tasks/:id` returns the whole resource
including the full comment thread. `GET /tasks/:id/workflow-projection` returns
a strict subset with the thread replaced by derived facts, and it supports
ETag/304 revalidation.

**The queue uses the projection by default.** `agent_task_queue.py` hydrates
through `GET /tasks/:id/workflow-projection` unless a lane explicitly sets
`TASKS_QUEUE_PROJECTION=0`. The default used to be off, and no real fleet
lane ever set the flag -- so the cheap path shipped and nothing used it
(task `f597a4a3` shipped the route; task `0e7a467f` flipped the default).
Treat a default-off rollout flag as a bug when the flag guards a cost-saving
path: shipping the cheap path does not reduce traffic when real callers never
set it.

Projection hydration is fail-closed. A projection read failure omits that task
and increments `taskProjectionOmissionCount` in the queue envelope; the queue
does not silently fall back to the raw detail route, because that fallback
would hide an outage and restore the egress cost. A pass with a non-zero
omission count is not admissible as an egress measurement.

Readers that need the full comment thread stay on the detail route and say
why: `agents/workflows/content-tasks/scripts/common.py` and `load_task.py`
(parse lobster state from comment bodies), and the Tasks API CLI's `get` and
`--summary` output (full resource contract and blocking-comment prose).
`agents/workflows/content-tasks/scripts/check_off_quinn_acs.py` reads only the
task `description`, so it reads it from the compact projection and keeps the
detail route as a fallback for a task the projection cannot serve (an
archived task, which the projection filters out). The per-caller audit table
lives in `agents/skills/ops/tasks-api/SKILL.md`.

### Measuring the change (task `0e7a467f` AC4)

The baseline is the production `pg_stat_statements` entry for the raw detail
route's comment-loading query: 70,352 calls / 2,160,711 rows over 14 days
(measured since the Dec 10 stats reset). The post-deploy check re-reads the
same query identity after a normal 24-hour heartbeat window and compares calls
and rows; a measurement window shorter than a full heartbeat cycle, or one
that includes a projection outage, is not evidence.

### The Rust engine's per-task detail reads (task `ea61dc67` AC1)

The Lobster's Rust engine (`agents/workflows/feature-task`) reads a task's
**full detail** — including its whole comment thread — through
`api_client::api_get_task` (`agents/workflows/feature-task/src/api_client.rs:176`),
which is `GET /tasks/:id`. Every workflow-stage check that re-reads a task
therefore pulls the comment thread back over the wire.

**Scope (measured, not inherited).** The task description says "14+ sites
across the workflow modules"; the real population is **19 live call sites
across 6 modules**. The count is reproduced by:

```bash
git grep -n "api_get_task(" <ref> -- agents/workflows/feature-task/src \
  | grep -v "pub(crate) fn api_get_task"
```

The filter matters: a bare `git grep api_get_task` returns **27** hits — 3
doc comments in `api_client.rs`, 1 doc comment in `main.rs`, 3 `use`
re-exports, and the definition itself. A count that includes the definition
reports 20 call sites; one that includes only the doc comments reports 16.
Either way the audit scope is wrong. `main.rs:619` names `api_get_task` in a
doc comment and is **not** a caller.

**Classification rule.** The class records what the refreshed resource is
needed for **at that site** — the facts the site itself reads from the value
before the value is replaced by the next read or leaves the function:

- **(a)** genuinely redundant — the caller already holds the fresh resource
  from a prior response and re-fetches only to refresh it;
- **(b)** needs only status / gate / approval / description / assignee facts —
  comment prose is irrelevant to the decision;
- **(c)** genuinely reads comment bodies or markers — the full resource is
  required.

Where the audit is unsure, **(c) is the default**, because a site wrongly
called (b) silently loses a marker.

The class is a property of **one call site in one invocation**. It cannot
express a read that is needed the first time and then repeated: a site that
runs once per board member re-reads the same resource once per board member,
and each of those reads is (c) at the site while all but the first are (a)
redundancy **across invocations**. That second axis is recorded separately
below — see *Run-level redundancy — invocation multiplicity*.

#### The audit table

| # | site | enclosing fn | preceding op | what the refreshed value is needed for at this site | class |
|---|---|---|---|---|---|
| 1 | `spec_check_ready.rs:126` | `spec_check` | `PATCH` status=`open` + `workflowHandoff` | the reverted task's status and handoff in the returned envelope | (b) |
| 2 | `spec_check_ready.rs:237` | `ready_checks` | list of the implementer's active tasks | `is_delivered` → the `[implementer-prs]` / `[rowan-prs]` marker **and** its PR URL | **(c)** |
| 3 | `spec_check_ready.rs:514` | `code_task_ready_checks_with_envelope` | list of the implementer's active tasks | same delivery-marker read as #2, on the capacity-gate path | **(c)** |
| 4 | `spec_check_ready.rs:1343` | `reconcile_workflow_attention` | `POST /tasks/:id/attention-owners/reconcile` | the reconciled attention-owner stack | (b) |
| 5 | `spec_check_ready.rs:1452` | `transition_or_block` | `PATCH` status=<next> | the moved task, then `reconcile_workflow_attention` → `workflow_attention_owner` → `implementer_pr_urls` + `latest_lobster_delivery_failure`, both comment readers | **(c)** |
| 6 | `spec_check_ready.rs:1482` | `transition_or_block` | `PATCH` `workflowHandoff`=on-block | the blocked task's handoff | (b) |
| 7 | `verify_delivery.rs:492` | `revoke_and_route_stale_qa_approval` | `DELETE /tasks/:id/approvals/qa_agent` | the **revoked** approval row the QA gate must evaluate | (b) |
| 8 | `verify_delivery.rs:604` | `seal_pending_qa_override` | seal the human-override request | the sealed `qa_agent` grant | (b) |
| 9 | `verify_delivery.rs:610` | `seal_pending_qa_override` | error path — re-read to see the real state | the approval row's real state | (b) |
| 10 | `verify_delivery.rs:664` | `invalidate_qa_approval_for_live_contradiction` | none (standalone CLI read) | the `qa_agent` grant, the assignee, the status (for `attention_stack_after_qa_revocation`) | (b) |
| 11 | `verify_delivery.rs:1041` | `verify_delivery` | transition to `acceptance` that failed criteria | the delivery checklist, then `reconcile_workflow_attention` → the same two comment readers as #5 | **(c)** |
| 12 | `brain_spec_lifecycle.rs:136` | `rewrite_description_and_refresh` | `PATCH` description | the rewritten description | (b) |
| 13 | `brain_spec_lifecycle.rs:858` | `block_on_spec_drift_fluid` | `DELETE /tasks/:id/approvals/spec` | the revoked spec-approval row; the next read (#14) supersedes it | (b) |
| 14 | `brain_spec_lifecycle.rs:915` | `publish_spec_approval_handoff` | `PATCH` `workflowHandoff`=product_spec_approver | the handoff | (b) |
| 15 | `brain_spec_reconcile.rs:462` | `move_approved_chat_spec_if_needed` | `PATCH` description | the repaired description | (b) |
| 16 | `brain_spec_reconcile.rs:510` | `move_approved_chat_spec_if_needed` | `PATCH` description | the moved spec's description | (b) |
| 17 | `post_merge.rs:231` | `post_merge` | `PATCH` status=`doing` | the reverted task's status | (b) |
| 18 | `post_merge.rs:261` | `post_merge` | `PATCH` status=`acceptance` | the moved task's status | (b) |
| 19 | `feedback_aggregate.rs:95` | `feedback_aggregate` | spec-drift un-check | the un-checked spec | (b) |

**Totals: (a) 0 — (b) 15 — (c) 4.** The column counts **single call sites**;
the capacity-gate sites also carry a **run-level** multiplicity that a
per-call-site column cannot express — see *Run-level redundancy — invocation
multiplicity* below. The class-(c) sites are #2, #3, #5 and #11:
the two capacity-gate closures (which read the `[implementer-prs]` marker
through `is_delivered`) and the two sites whose refreshed value feeds
`reconcile_workflow_attention`'s comment readers. **#13
(`brain_spec_lifecycle.rs:858`) is (b), not (c):** the comment-reading
consumer `structured_spec_reapproval_after_auto_revoke`
(`brain_spec_lifecycle.rs:927`, called at `:773`) reads the **stage envelope's**
task, which predates #13's refresh, and #13's refreshed value is superseded by
#14 before any comment read.

#### Run-level redundancy — invocation multiplicity

The class column answers one question: **does this site need the full
resource?** It cannot answer "is this resource read once, or once per board
member?", because a call site's identity does not change when the same site
runs once per board member inside a single run. That second question is the
larger one for the capacity gate, and the first draft of this audit missed
it: it recorded **(a) 0**, which reads as "no reuse lever exists".

**The two capacity-gate sites (#2, #3) are the only sites with a run-level
multiplicity.** `spec_check_ready.rs:237` and `:514` call
`lobster_state::resolve_delivery_state` (`lobster_state.rs:182-221`) with
the closure `|task_id| api_client::api_get_task(&args.base_url, task_id)`.
The function keeps the candidates whose `status == "doing"` and whose
`assignee` is the implementer (`lobster_state.rs:194-201`) and
**detail-fetches each one** (`lobster_state.rs:202`) — the list route
carries no comment bodies, so the marker read needs the detail route. The
gate runs **once per stage-checked task**, and `list_all_active_tasks`
(`lobster_state.rs:95-116`) returns the whole board
(`status=open|ready|doing|acceptance&limit=10000`).

One board sweep therefore fetches, for every board member, the detail of
every **other** `doing` task of the same implementer. At the board shape
measured on 2026-12-30 (110 active tasks; Rowan 76 tasks / 8 `doing`, Lox 11
/ 4) one sweep is:

- Rowan: 76 stage-checked tasks × 7 other `doing` candidates = **532**
- Lox: 11 × 3 = **33**
- **~565 detail reads per board sweep**

of which the first read of each task is the (c)-necessary one and the rest
are re-reads of a resource the same run already holds. That is the shape of
the hourly `:12` wave: the production `pg_stat_statements` delta for the
detail route's comment-loading query is **560 / 562 / 1 042 / 1 058** calls
across four consecutive sweeps, and roughly **74 of every 75** reads of a
given `doing` task inside one sweep are re-reads.

**Why this is class (a) at run level.** By the definition above, (a) is "the
caller already holds the fresh resource from a prior response and re-fetches
only to refresh it". Across one sweep that is literally what happens: the
second board member's capacity check re-reads the detail of the same
`doing` task the first board member's check read moments earlier in the
same run, to see whether a delivery marker landed. The class column stays
**(c)** because the site genuinely reads a marker comment — dropping the
fetch would lose the marker — but the repetition is redundant work that the
run does not have to do.

**What it changes for AC2 and AC3.** The two levers cut different costs:

- **reuse** (evaluate each implementer's delivery state once per run):
  ~565 detail reads per sweep → ~14 (one per `doing` task), about **40×**
  fewer calls, with **no new API surface**;
- **conditional read** (a validator on `GET /tasks/:id`): every remaining
  read becomes a `304` and the heavy comment-loading query stops running —
  the request count does not fall, the payload and query cost do.

The reuse lever is the larger one on request count, and it is the one a
per-call-site audit cannot see. It is not free: each stage check is a
**separate process**, so the reuse needs a persistence design — a
short-lived per-run cache, or a server-projected `delivered` flag — and it
must respect the crate's own divergence note (`lobster_state.rs:155-158`):
the crate's counted set is a strict subset of the server's delivered set, so
a reused value can only ever count **more** against the capacity limit,
never fewer.

#### Design note A'' — evaluate each implementer's delivery state once per sweep

The run-level axis above names the redundancy but not the fix, and the fix
has one constraint that decides its whole shape: **the ~76 stage checks of
a board sweep are 76 separate processes.** Inside one process each
`doing` candidate is already fetched exactly once, so an in-process memo
buys nothing — the reuse has to span processes, or the reads have to move
to a source that is already shared.

That leaves three shapes. The first two remove the reads; the third makes
them cheap, and none of them excludes the others.

**Option 1 — server-projected `delivered` flag (tasks-api-owned).** The
Tasks API projects, per task, whether a delivery marker exists
(`delivered: true`), computed server-side from the same marker comment
thread the crate reads today. The capacity gate then needs only the board
LIST it already performs (`lobster_state.rs:95-116`): the projected flag
travels with the list payload, the detail route is never called, and a
sweep costs ~0 detail reads instead of ~565. This is the only shape that
also removes the counted-set divergence (`lobster_state.rs:155-158`): the
server's delivered set becomes the single source of truth the crate counts
against, instead of a strict subset it reconstructs from comment text.
Cost: a new server-side contract (the projection's field set) and a
tasks-api change — it needs the API owner, not only the workflow owner.

**Option 2 — cross-process short-lived cache (Lobster-owned).** A shared
cache keyed by task id → delivery-marker state, written by the first
process that reads a candidate and read by the other 75 within the sweep.
No server change, and the crate's shape stays as it is. Cost: the cache
has to live somewhere all 76 processes can see, which is new
infrastructure on the Lobster side, and it is stale by construction — a
marker posted mid-sweep is missed. The staleness fails **safe** only
because of the subset rule: a reused value can count more against the
capacity limit, never fewer (`lobster_state.rs:155-158`), so a stale
cache can block an implementer who has in fact delivered, but cannot admit
one who has not.

**Option 3 — conditional read on the same route (AC3).** A validator on
`GET /tasks/:id` leaves the request count unchanged (~565 per sweep) and
makes every one of those requests a `304`, so the heavy comment-loading
query stops running. This composes with Option 1 or Option 2 and is the
shape AC3 describes today.

**What each shape leaves open.** Options 1 and 2 change the *call shape*
of the capacity-gate sites (#2 and #3 of the audit table): the per-site
class column would then read (a) for those two sites, because the gate
would hold the resolved state rather than re-read it — the run-level axis
stays the record of the multiplicity, the per-site column stays the
record of what the site needs. Both options also need the affected
call-site tests to pass unmodified (AC4), and the after-window
measurement (AC5) would be a per-sweep drop from ~554-565 to ~14
(Options 1/2) or a drop in the detail query's rows with the request count
unchanged (Option 3).

**The decision this note exists for.** Options 1 and 2 are the same
reduction with different owners: Option 1 removes the reads and the
divergence but needs a tasks-api contract change; Option 2 needs no
server change but adds cross-process cache infrastructure and a staleness
window. Option 3 is orthogonal and can land either way. Nothing here has
been implemented — this is the option set for the design decision.

#### Finding 1 — no class (a) cut at the call-site level

The design's step 2 is "class (a) call sites: reuse the held resource … the
call sites simply stop re-fetching." **The audit finds no class (a) site**, so
that cut has an empty set at the call-site level. The cut exists one level
up, at the invocation level — see *Run-level redundancy — invocation
multiplicity* above — but it is a run-level reuse, not a per-site deletion.
Two measured facts explain why no single call site can be cut:

1. **The preceding write's response cannot replace the read.**
   `PATCH /tasks/:id` re-reads the row with
   `include: { tags, attentionOwners, approvals, dependencyInclude }`
   (`services/tasks-api/src/routes/tasks.ts:874-884`) — **no `comments`** — and
   answers `mapTask(task, …)` (`:1239`). The PATCH response therefore holds
   every fact except the comment thread. Substituting it for the detail read
   drops the thread.
2. **The comment thread is load-bearing across the stage boundary.** The
   stage envelope is the JSON the stage writes on stdout; the next stage
   reads it back with `api_client::read_envelope()`
   (`agents/workflows/feature-task/src/api_client.rs:109-113`, stdin) and
   starts with `reconcile_workflow_attention(&args, &mut env)`. That call
   reaches `reconciled_attention_owners` → `workflow_attention_owner`
   (`spec_check_ready.rs:609-656`), which reads `implementer_pr_urls(task)`
   (`product_spec_parsing.rs:500` — the `[implementer-prs]` / `[rowan-prs]`
   markers) and `latest_lobster_delivery_failure(task)`
   (`spec_check_ready.rs:708-781` — the `[lobster-state]`,
   `[qa-agent-blocked]` and `[implementer-prs]` markers). **A stage envelope
   whose `task` has no comment thread breaks the next stage's attention
   reconciliation.**

So a "redundant refresh" read cannot simply be deleted: it is the only place
the envelope's thread is refreshed. The lever is not *fewer reads* but
*cheaper reads* — which is what conditional reads on the **same route** do.

#### Finding 2 — a route swap to the compact projection is not available either

`GET /tasks/:id/workflow-projection` (`services/tasks-api/src/routes/tasks.ts:673`)
already answers `304` against the per-task `task_projection_revision` row, and
its payload is derived by the same helpers as the detail payload
(`_workflowProjection.ts:536-577` carries `description`, `status`,
`specChecksum`, `assignee`, `approvals`, `attentionOwners`). But it carries
**no comment thread**, so by Finding 1's second fact a projection-shaped task
cannot be the stage envelope's `task`. The projection can serve a **read-only
side query** (as the queue does), not a stage's own task. The only shape that
preserves the envelope contract is a conditional read on `GET /tasks/:id`
itself: same route, same shape, `304` when the task is unchanged, and the
client keeps the thread it already holds.

`GET /tasks/:id` has **no** `ETag` and **no** `304` branch today — the only
two conditional-read paths in the service are the list route
(`tasks.ts:320-327`) and the projection route (`tasks.ts:703-716`). That is
the server-side precondition AC3 depends on, and it is the open question to
the design owner.

#### Finding 3 — the projection's field set is documented wrong

`docs/systems/tasks.md` says the projection excludes "`description`, comment
threads, approval rows, attention-owner audit details, dependency references
and `specChecksum`". The code says otherwise: `_workflowProjection.ts:536-577`
includes `description`, `specChecksum`, `approvals` and `attentionOwners`, and
the route's own comment (`tasks.ts:670-672`) states that the projection's
`workflowGates`, `approvals` and `attentionOwners` "are identical to the detail
route's". The doc paragraph is stale. The projection's real exclusions are the
comment thread and the attention-owner audit details.

#### AC1 guard

AC1's verification also asks for "a test or lint [that] greps the call sites
and fails if the table and the code disagree". That guard is
`tests/test_lobster_refetch_audit_table.py` — a Python unittest that re-derives
the live `api_get_task(` call sites from `agents/workflows/feature-task/src`
and compares them with the table above, site by site:

```bash
python -m unittest discover -s tests -p 'test_lobster_refetch_audit_table.py'
```

It fails when a call site has no row, a row has no call site, a row's recorded
`file:line` has drifted, a row's enclosing function no longer matches the
code, a class is not one of (a)/(b)/(c), or the totals line disagrees with the
rows. CI runs it unconditionally in the `python workflow tests` job, so a
future call site cannot land without a row in this table.

The guard earned its keep on its first run: the totals line in the first draft
of this section said **(a) 0 — (b) 14 — (c) 5** while the rows said 15 (b) and
4 (c). The rows are right (see the note on #13 above); the totals line was
wrong and is corrected above.

#### The Rust client's conditional-read transport (task `ea61dc67` AC3)

The server half of a conditional read is a precondition (Finding 2 above); the
**client half** is the Lobster's Rust transport module
`agents/workflows/feature-task/src/api_conditional.rs` (PR #1343). `api_get`
and `api_get_task` (`agents/workflows/feature-task/src/api_client.rs`) read
through it, so every per-task read the engine makes can be conditional as
soon as the route it reads emits a validator.

**The contract**, deliberately identical to the Python client's
`conditional_get_json` (`agents/skills/ops/tasks-api/tasks_api_client.py`):

- a `200` that carries an `ETag` stores the validator and the body;
- a `200` with **no** validator **drops** any older entry for that path — a
  live body with no validator is not reusable, and keeping the older entry
  would present a validator the server no longer recognises;
- a `304` is the **only** thing that authorises reuse of a stored body — the
  cache is never an offline fallback;
- a `304` with no stored entry is a **protocol error**, not a fresh body;
- every other failure propagates, and the last-good body is left untouched.

**Storage.** One durable file, written atomically (temp file then rename) with
owner-only `0600` permissions:
`~/.openclaw/cache/tasks-api/feature-task-lobster/task-responses-v1.json`
(override: `FEATURE_TASK_CACHE_PATH`). Entries are keyed by
`(origin, credential scope, path)`. The credential scope is a SHA-256 digest
of the `Authorization` header — the credential itself is never written to
disk, so one caller's body can never be replayed for a caller holding a
different credential. The path is part of the key, so a detail-route entry
(`/tasks/:id`) and a projection-route entry
(`/tasks/:id/workflow-projection`) can never be confused for one another even
though they share one file.

**What the transport buys today: a conditional read on the detail route.**
`GET /tasks/:id` now emits a validator and has a `304` branch — the server
half of AC3, shipped in the same PR as the client half. Before that change
the service's only conditional paths were the list route
(`tasks.ts:320-327`) and the projection route (`tasks.ts:703-716`), and on
the detail route the transport therefore stored nothing: every read stayed a
full `200`. The detail route's validator is described in the next section.

**The transport picks no route.** It is route-agnostic and keyed by path, so
the same module serves whichever route a call site ends up on. The per-site
route selection — whether a call site should move to the compact projection
route instead — is still open on task `ea61dc67`, and is recorded there, not
here.

#### The transient-read retry: the Fly restart window

A conditional read protects the *payload*. It does not protect the read from
the **app being briefly absent**.

The Tasks API is served by a single Fly Machine
(`sindustries-platform-production`, machine `8d9905bed43548`). A Fly *secret
write* — `flyctl secrets set` — is implemented as a **restart-only Machine
deployment**: the running Machine is replaced. The repo already documents
this (`infra/cloud/platform/platform-provision-secrets.mjs`), and the
**production** deploy workflow's own header states it
(`.github/workflows/deploy-production-platform.yml`): *"Provisioning is not a
no-op: a secret write restarts the app's Machines"*. The workflow writes
secrets on every deploy **for which provisioning is enabled**, because the
step is behind the `PRODUCTION_PLATFORM_PROVISION_ENABLED` gate (same file,
step *Provision the production platform app and its secrets*).

While the Machine is restarting, the Fly edge cannot reach it and answers
every request with **HTTP 502**. That is not a statement about the request —
it is the edge saying "the app behind me is briefly gone".

**Measured, 2026-12-30** (the Task Lobsters soft fail, cron
`3c2fa067-73a6-4c2d-a23b-71c78f3418c3`):

| when | what |
|---|---|
| `18:57:31Z` | Fly release **v95** created — the secret write |
| `18:57:38Z` | the Machine's `updated_at` — the restart landed |
| `18:57:38Z` → | the Lobster's 9 per-task reads and the content Lobster's discovery read all answer **502**, in one burst at the end of the sweep |
| ~`18:59:18Z` | the next probe answers normally |

The blast radius was disproportionate to the blip: **9 of 94** tasks answered
`status code 502`, so the Lobster returned `ok=false` and the cron reported a
soft fail; and the content Lobster's discovery read never returned a body, so
it wrote a **0-byte** capture.

**The contract.** A read that fails transiently is retried within a bounded
budget. The Rust half lives in `agents/workflows/feature-task/src/api_retry.rs`
(`with_transient_retry`); the Python half in
`agents/skills/ops/tasks-api/tasks_api_client.py`
(`_read_with_transient_retry`). The two are deliberately identical, and the
conditional-read rules above are unchanged — the retry sits **below** the
conditional read, not inside it.

- **Only idempotent reads retry.** A `GET` can be retried safely. A
  `POST`/`PATCH`/`DELETE` cannot: a request that failed in transit may still
  have been applied, so a blind retry can double-apply it. The write paths
  are not wrapped.
- **Only gateway-class statuses retry:** `502`, `503`, `504`. A `4xx` is
  deterministic (a bad credential, a missing task, a conflicting state) and
  retrying it only wastes the budget.
- **`429` is deliberately NOT retried.** A rate limit is a signal to slow
  down; retrying it from a many-task sweep amplifies the very pressure that
  caused it.
- **The budget is bounded.** One read retries for at most 60s of sleeping
  (`1, 2, 4, 8, 15, 15, 15` seconds), which covers the measured restart
  window with margin.
- **A sustained outage fails fast.** After 3 consecutive reads have each
  burned the whole budget, further reads fail immediately instead of
  spending another minute each. Without this, a 94-task sweep against a dead
  API would spend 94 × 60s rediscovering that the API is down. Any
  successful read resets the counter.

**What this does NOT fix.** The retry makes the clients *survive* the
restart; it does not stop the restart. The provisioner still writes secrets
on every deploy, so every production deploy still replaces the Machine and
still produces a 502 window. Removing that write when the live values are
unchanged is tracked separately.

#### The detail route's validator (task `ea61dc67` AC3 — the server half)

`GET /tasks/:id` is the route the Lobster's Rust engine actually reads
(`api_get_task`). It is the heaviest read in the fleet: it loads the task
row, its tags, its **whole comment thread**, its approvals, its attention
owners and its dependencies. The board sweep measured on task `ea61dc67`
costs roughly **565** such reads per sweep, and the sweep is repeated by the
engine's capacity gate once per stage-checked task.

The route now answers a conditional request the same way the projection route
already did:

- the **durable per-task revision** (`TaskProjectionRevision`) is read
  **before** the heavy query, so an unchanged task costs one small row read;
- a matching `If-None-Match` is answered `304` **without** the comment
  thread ever being loaded;
- the validator is a weak `ETag` carrying a contract version, the per-task
  revision, a hash of the resolved required-approvals policy and a hash of
  the caller's authorization scope;
- `Cache-Control: private, no-cache` and `Vary: Authorization` are set, so a
  shared cache can never replay one scope's body to another scope.

**The revision covers the whole payload.** The triggers that advance
`TaskProjectionRevision` fire on writes to the task row, its tags, its
comments, its approvals, its attention owners and its dependencies — exactly
the set the detail route loads. The detail payload is a **superset** of the
compact projection payload, so one per-task revision serves both routes and a
write that changes the projection also changes the detail.

**The detail and projection validators never cross-match.** Both routes read
the same revision, so they would otherwise produce validators that differ
only in the contract version — and a projection validator sent to the detail
route would be answered `304` for a body the client never fetched, after
which the client would replay the projection as the task detail and silently
drop every comment. The detail route therefore carries its own contract
version (`tasks-detail-v1`), distinct from the list (`tasks-summary-v2`) and
projection (`tasks-projection-v1`) contracts.

**A missing revision row is a deploy defect, not a cache miss.** If the
revision row is absent but the task exists, the route answers `500` and logs
the missing-migration error, rather than answering without a validator — a
response with no validator would let a client hold a stale read forever. An
unknown task id still answers `404`.

## Reviewer capability and domain gate on PR open (2026-12-31, task `36c77c05`)

**The gap.** `gh pr create --reviewer <login>` succeeds and GitHub records the
request, so the `requested_reviewers` postcondition in `pr-open` passes — but a
PR whose reviewer holds `read` on the repo can never reach the merge gate,
because a read collaborator's APPROVE does not count toward
`required_approving_review_count: 1`. Measured on `sindustries#1335`: the
reviewers were `Stoff81` (admin), `ashstoffer` (**read**) and `ivystoffer`
(write); only `rowanstoffer` and `Stoff81` ever satisfied the gate, and
`ivystoffer` had no domain relevance to the ops/tasks-api paths that changed.
Being a collaborator is not being capable.

**The mechanism.** Three scripts under `agents/skills/dev/pr-open/scripts/` plus
one registry, `agents/skills/dev/pr-open/reviewer-routing.json`:

- `assert-opener-identity.sh` — the effective credential must authenticate as
  the expected login AND come from this agent's own profile. A shared profile
  can hold the same login (Lox and Quinn both used `quinnstoffer` before the
  native per-agent identity landed), so a login-only check cannot detect a
  borrowed credential.
- `assert-reviewer-capability.py` — for every requested reviewer: the LIVE
  `collaborators/<login>/permission` must meet the minimum for its registered
  role (`write` for `blocking`, `read` for `visibility`); a `blocking`
  reviewer's registered domains must cover the domain of the changed paths; and
  the request set must contain at least one permission-capable, domain-relevant
  blocking reviewer who is not the PR opener. A refusal names the offending
  login. The changed-path set is **required**: an absent or empty set is a
  refusal, not a skipped check, because a domain check with nothing to check
  against cannot show a reviewer to be domain-relevant.
- `open-pr.sh` — the single sanctioned entry point: identity check, reviewer
  capability + domain check, `gh pr create`, then the `requested_reviewers`
  REST postcondition. The first two run before the create; the postcondition
  runs after it and **closes the PR** if GitHub recorded no reviewer, so a PR
  is never left open without a reachable reviewer. Every step fails closed:
  an unresolvable changed-path set is refused with the failed resolutions
  named, because degrading the domain axis to permission-only is the #1335
  shape this gate exists to stop.

The registry declares each reviewer's role and domain coverage (`quinnstoffer`
all domains; `rowanstoffer` ops/platform/general; `ivystoffer` content;
`ashstoffer` and `loxstoffer` visibility because they hold `read`; `Stoff81`
visibility) and maps changed paths to a domain by longest-prefix match
(`content`, `ops`, `platform`, `general`).

**Why the old check was not enough.** `requested_reviewers` is a presence
check, and a presence check is satisfied by a reviewer who can never act on
the PR. The postcondition now asserts the property the merge gate actually
counts — write-or-better, plus domain relevance — instead of the presence of a
name in a list.

**A check that could not run is not a check that passed.** The first version
of `open-pr.sh` resolved the changed paths with `git diff … || git diff … ||
true`, so a failed resolution left an empty file, the domain axis was skipped
with a note, and the reviewer was accepted anyway — degrading the gate to the
permission-only check that is the #1335 shape. The same applies to the
postcondition: the script used to print "refusing to leave PR open" while
leaving the PR open. Both now fail closed and both are covered by regression
cases in `agents/skills/dev/pr-open/tests/`.
