---
status: superseded
task_id: f597a4a3-027e-4146-9276-2967a8e43b59
product_spec: n/a (code task; task description is the source of truth)
parent_design: docs/specs/tasks-neon-egress-reduction-tech-design.md
shipped_pr: https://github.com/Stoffer-Industries/sindustries/pull/1203
shipped_date: 2026-12-12
superseded_by:
  task_id: feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c
  tech_design: docs/specs/agent-compact-task-reads-tech-design.md
  shipped_pr: https://github.com/Stoffer-Industries/sindustries/pull/1247
  shipped_date: 2026-12-18
  rationale: >
    Slice 3(c) of the projection implementation stopped shipping the comment
    BODY. The response shape in this document still describes the projection
    as carrying "text" on latestProgressComment and latestDeliveryComment,
    with a 16 KB cap and a `truncated` flag - in the "### Response" example
    (the latestProgressComment / latestDeliveryComment rows), in semantics
    item 1 ("the server returns the comment *text*"), and in semantics item 5
    ("No unbounded field"). The shipped contract carries facts, not prose:
    each slot has eight keys (id, author, createdAt, updatedAt, kind,
    markerClass, deliveryUrls, reportsMissingDelivery) and no body at all -
    the contract tests assert `text` is undefined. The task comment on
    f597a4a3 records the same supersession.
---

# Compact workflow projection for automation clients — tech design (slice 2)

> **Superseded by task `feb028e2-790e-42f2-ae5f-cb4ed2b6ba4c`** (2026-12-18), slice 3(c) — PR [#1247](https://github.com/Stoffer-Industries/sindustries/pull/1247).
>
> The response shape described below is **not** the shipped contract. Slice 3(c) stopped the comment **body** from crossing the wire: `latestProgressComment` and `latestDeliveryComment` now carry eight facts — `id`, `author`, `createdAt`, `updatedAt`, `kind`, `markerClass`, `deliveryUrls`, `reportsMissingDelivery` — and **no `text`** (the contract tests assert `text` is `undefined`). The 16 KB cap and the `truncated` flag described in semantics item 5 (`No unbounded field`) have no counterpart, because there is no body to truncate.
>
> The replacement design is [`docs/specs/agent-compact-task-reads-tech-design.md`](./agent-compact-task-reads-tech-design.md) (the response-shape table under `### GET /tasks/:id/workflow-projection — response shape`, row `latestProgressComment` / `latestDeliveryComment`); the live contract is `docs/systems/tasks.md` (derived comment facts).
>
> This doc's body remains below for historical reference; it is no longer the source of truth for the compact projection's comment slots.

## Links and delivery metadata

- Task: `f597a4a3-027e-4146-9276-2967a8e43b59` (`💻 Reduce Tasks/Neon egress from full-thread polling`)
- Parent design: `docs/specs/tasks-neon-egress-reduction-tech-design.md` (status `draft`, the board/ETag work already on `main`)
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-f597a4a3-workflow-projection-endpoint` (implementation branch, carries this design)
- Design branch: `task-f597a4a3-compact-workflow-projection` (this document's original commit, `d5c61ea8`)
- Worktree: `/Volumes/WD1/worktrees/rowan/f597a4a3-workflow-projection`
- Repositories involved: `sindustries` only (`services/tasks-api` + `agents/skills/ops/tasks-api`).
- Clarification: one clarification is needed before implementation and it is the only one — **Quinn must confirm the projection shape in "Decision needed" below.** Everything else is determined by the code that consumes the endpoint: the contract in this document is derived from the queue script's actual reads, not from a guess about them.

## Problem

Slice 1 of the tooling fix (PR #1197, merged `40f49681`) removed duplicate task-detail reads inside one queue pass. It did not make a single read cheap. The remaining traffic is the agent fleet pulling **entire comment threads** on every task it hydrates.

Measured on 2026-12-11 with an instrumented production run of the unmodified queue script (`agents/skills/ops/tasks-api/scripts/agent_task_queue.py`):

| lane | bytes / pass | HTTP calls | share from task detail |
|---|---|---|---|
| Quinn | 5 041 850 | 126 | 4 784 265 (94.9 %) |
| Rowan | 2 455 311 | 59 | 2 434 065 (99.1 %) |
| Ash | 170 628 | 13 | 169 362 (99.3 %) |
| Lox | 4 113 | 13 | 2 840 (69.0 %) |

At the recorded cadences those four readers alone produce **15 167 006 B/h**. AC1's ceiling is 5 GB/month = **6 944 444 B/h**. The non-fleet floor (the one hour with zero successful agent passes) is **696 782 B/h ≈ 0.50 GB/month**. So the fleet is the whole gap.

Two tasks dominate: `f597a4a3` (578 778 B, 103 comments) and `7e70591b` (493 414 B, 172 comments) are **74 %** of the QA lane's bytes.

## Why a client-side fix is impossible (this is the finding that changes the plan)

The obvious cheap fix — "give the queue a bounded comment tail" — cannot work, for two independent reasons that are now proven rather than assumed.

**1. The list payload cannot supply what the queue needs.** The queue reads, per task: `approvals` (the `tech_design` approval row), `attentionOwners`, the derived `workflowGates`, and the comment-derived facts. Live inspection of the deployed list contract (`GET /api/v1/tasks?sort=priority&limit=3`, 2026-12-11T20:0xZ) returns exactly fifteen keys per task:

```
archivedAt, assignee, blocked, completedAt, createdAt, dueAt, id,
priority, status, statusChangedAt, tags, taskType, title, updatedAt
```

`comments`, `approvals`, `attentionOwners`, `workflowGates`, `dependencies` and `description` are all absent. The list route *loads* marker comments, approvals and attention owners in the database to derive the gates, then strips them before the response — so the derivation exists server-side and the facts are thrown away on the wire.

**2. There is no comments endpoint to page.** The API exposes `POST /tasks/:id/comments` and nothing else for comments. The full thread is only obtainable from `GET /tasks/:id`, which loads `comments` with no filter, no limit and no query parameter.

So a client-side tail would have to keep calling the full-detail endpoint. **The projection must be API-owned.**

This also falsifies one assumption in the parent design (`docs/specs/tasks-neon-egress-reduction-tech-design.md`, "Deployment, compatibility, and rollback"):

> Existing automation clients generally consume only summary fields for list/queue discovery.

They do not. The agent queue is a detail-only consumer, by necessity, and it is the largest consumer of the API. This document is the amendment to that assumption.

## What the queue actually reads from the comment thread

Derived from `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` (not from an estimate). The thread is used for exactly seven facts:

| client helper | fact | today |
|---|---|---|
| `_has_prefix(texts, (TECH_DESIGN_TAG,))` | any comment starts with `[tech-design]` | boolean over all comments |
| `_has_prefix(texts, (TECH_DESIGN_WAIVER_TAG,))` | any comment starts with `[tech-design-not-required]` | boolean over all comments |
| `_has_prefix(texts, DELIVERY_TAGS)` | any comment starts with `[implementer-prs]` / `[rowan-prs]` | boolean over all comments |
| `_latest_progress_comment(texts)` | the **last** comment starting with `[feature-task-progress-checklist]` / `[code-task-progress-checklist]` | one comment's text |
| `_delivery_urls(texts)` | URLs inside the **last** comment starting with `[implementer-prs]` / `[rowan-prs]` | one comment's text |
| `task.get("dependencyBlocked")` | derived boolean | server-derived already |
| `task.get("workflowGates")` / `approvals` / `attentionOwners` | derived gate state | server-derived already |

The queue does **not** read `description`, and does **not** read the `dependencies` relation (it reads the derived `dependencyBlocked` boolean). The only free-form text it needs is two individual comments.

Every one of these facts is computable in the database with an indexed `startsWith` filter plus `ORDER BY createdAt DESC LIMIT 1` (latest) or `EXISTS` (any). No thread has to cross the wire.

## The contract

### Endpoint

```
GET /api/v1/tasks/:id/workflow-projection
```

Same auth, same authorisation scope as `GET /api/v1/tasks/:id`. Additive: the detail endpoint is untouched, and the existing board and Mission Control clients keep working unchanged.

### Response

```jsonc
{
  "data": {
    "id": "<uuid>",
    "status": "doing",
    "assignee": "Rowan",
    "taskType": "code",
    "priority": "urgent",
    "blocked": false,
    "dependencyBlocked": false,
    "tags": ["code-task"],
    "updatedAt": "2026-12-11T19:32:54.086Z",

    // derived comment facts — the replacement for the thread
    "hasTechDesign": true,
    "hasTechDesignWaiver": false,
    "hasDeliveryMarker": true,
    "latestProgressComment": { "createdAt": "...", "text": "..." },  // null if none
    "latestDeliveryComment": { "createdAt": "...", "text": "..." },  // null if none

    // unchanged from the detail contract
    "approvals": [ { "type": "tech_design", "state": "approved", "approver": "quinnstoffer" } ],
    "attentionOwners": [ { "name": "Quinn", "position": 0 } ],
    "workflowGates": [ { "type": "qa_agent", "state": "outstanding", "owner": "Tom" } ]
  }
}
```

### Semantics that must hold (these are the correctness guarantees)

1. **`latestDeliveryComment` / `latestProgressComment` are the same comments the client would have picked.** "Last" means the newest by `createdAt`, then `id` — the same ordering the detail route already uses (`orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]`). The client keeps its own URL regex: the server returns the comment *text*, the client extracts URLs, so there is one source of truth for the regex.
2. **`hasTechDesign` / `hasTechDesignWaiver` / `hasDeliveryMarker` are true iff *any* comment carries the prefix**, matching `_has_prefix`'s `any(...)` semantics. A boolean computed from `EXISTS`, not from the tail.
3. **`workflowGates` is derived exactly as the detail projection derives it.** The delivery-evidence rule reads marker comments; the projection must load the same marker comments (`deliveryEvidenceCommentWhere()`) and call the same mapper (`mapTask` / `mapTaskOptionsFor`). If the projection's gate differs from the detail's gate for the same task, that is a bug, not a variant.
4. **The projection is a strict subset of the detail payload.** Any field the detail returns for a task is either present here identically or deliberately omitted, and the omissions are named: `comments` (replaced by the facts), `description`, `dependencies` (both unused by the queue; `description` stays available through the detail endpoint). The shipped projection omits twelve detail fields in total, and all twelve are named here so the contract is checkable rather than asserted: `comments`, `description`, `dependsOn`, `dependsOnIds`, `archivedAt`, `attentionOwnerDetails`, `completedAt`, `createdAt`, `dueAt`, `specChecksum`, `statusChangedAt`, `topAttentionOwner`. The queue reads none of the undeclared ten — `topAttentionOwner` is an output field the queue computes from the position-0 entry of `attentionOwners`, which the projection carries identically, and the remaining nine are unread by every consumer of the payload.
5. **No unbounded field.** `latestProgressComment.text` and `latestDeliveryComment.text` are single comments and are bounded by the comment author's post; if either exceeds a cap (proposed: 16 KB), the endpoint truncates and sets `truncated: true`. A truncated delivery comment still yields its URLs if the URL appears in the retained prefix; the client must treat a truncated delivery comment as "delivery evidence present but possibly incomplete".

### Why this is not a second source of truth

The facts are derived **in the same place, by the same code, from the same rows** that produce the detail payload. There is no stored denormalised copy, no cache, and no second writer. The projection is a read shape, not a new state.

## Expected effect

Per-task bytes today: 7 KB – 580 KB (thread-dominated). Per-task bytes after: the scalar fields plus at most two comments plus a handful of gate/approval rows — order of **1–10 KB**, and independent of thread length. On the measured mix that is roughly a **20–50× reduction of the fleet's detail traffic**, which takes the fleet's contribution from ~15.17 MB/h (or ~10.4 MB/h after slice 1) to the low MB/h, i.e. from ~11–13 GB/month projected to roughly the **0.5 GB/month non-fleet floor plus a small fleet share** — inside AC1's 5 GB/month ceiling. The precise figure must be measured, not asserted: the plan in "Rollout" produces the measurement.

This is the only identified route to AC1. The board's own list path is already effectively free (conditional GET, 0 B/poll on an unchanged dataset) and the SSE heartbeat and content-scheduler poll are not where the residual is.

## Rollout

1. **API first** (`services/tasks-api`): add the route, the projection mapper, and the contract tests. Deploy. The endpoint is additive, so this step alone changes no traffic.
2. **Measure the endpoint in production** for the live task set: bytes/task and total bytes for the same task ids the queue hydrates today.
3. **Then the queue** (`agents/skills/ops/tasks-api/scripts/agent_task_queue.py`): read the projection instead of the detail, keeping the existing helper functions operating on the projection's fields. One lane first (Rowan's), then the other three.
4. **Then re-measure the fleet** and record the before/after on the task.

**Rollback:** the queue change is one call site and reverts by pointing it back at `GET /tasks/:id`; the API endpoint is additive and can stay. No schema change, no migration, no rollback ordering problem.

**Timing:** the after-window opens **2026-12-12T11:00:00Z** and closes **2026-12-13T11:00:00Z**; the capture (`63d26037`) fires **2026-12-13T13:28:45Z** and the series stops being re-readable around **2026-12-19T11:00:00Z**. A lane switched before the window opens changes the instrument inside the measured window, so — as QA (Ash) noted — the record must state which instrument was in force in each hour of the window. A lane switched after the window opens leaves the window clean but leaves the fleet cost in the measurement.

## Alternatives rejected

1. **Bounded comment tail in the client.** Rejected: the thread is only reachable through the full-detail endpoint, and a tail can silently lose an old-but-authoritative marker. (This was already flagged in the 2026-12-11T18:07Z task comment; the endpoint-level absence of a comments route closes the question.)
2. **Reduce heartbeat cadence.** Rejected: it games the measurement instead of reducing cost per unchanged check, and the AC1 criterion is about normal usage.
3. **Store a denormalised projection table.** Rejected: it creates a second source of truth and a new invalidation problem, for no benefit over a read-time projection.
4. **Extend the list summary with gates/approvals.** Rejected for now: the list is the board's hot path at 30 s; adding per-task gate rows back into it would re-inflate the payload the ETag work just shrank. The projection is a separate, automation-only endpoint.

## Test plan

- `services/tasks-api/test/`: for a seeded task with comments — no comments, a tech-design comment, a waiver comment, a delivery comment, an out-of-order pair of progress comments, and a comment whose text merely *contains* `[tech-design]` without starting with it (must be `hasTechDesign: false`).
- Parity test: for the same task, the projection's `workflowGates`, `approvals` and `attentionOwners` are byte-identical to the detail endpoint's.
- "Last" test: two progress comments → the projection returns the newer one, matching `_latest_tagged_comment`'s reversed scan.
- Size test: a task with 500 comments projects to a payload under 16 KB.
- Client test: the queue classifies a set of tasks identically before and after the switch (a golden classification test over a seeded corpus — this is the regression that matters most).

### AC mapping

| AC | Verification |
|---|---|
| AC1 | Byte measurement of the projection endpoint against the same task ids, then a fleet before/after using the existing `scripts/read-neon-egress-window.mjs`; recorded in `docs/ops/tasks-neon-egress-measurement.md`. |
| AC2 | The projection is a strict subset of the detail contract; the list contract is unchanged by this slice. |
| AC3 | Unaffected — the ETag path is untouched. |
| AC4 | Unaffected — board and scheduler cadence are untouched. |
| AC5 | The API contract tests, the size test and the golden classification test above. |

## Decision needed (Quinn)

1. **Confirm the shape**: API-owned `GET /tasks/:id/workflow-projection` with the seven derived comment facts and unchanged gates/approvals/attention owners — as specified above — or a variant.
2. **Confirm the scope of the change**: the API endpoint plus the four agent queue lanes in one PR, or the API endpoint first (so the projection can be measured in production before any lane depends on it). Recommendation: **API endpoint first**, measured, then the lanes — it keeps the risky part (the contract) reviewable on its own and produces the number AC1 needs before anything depends on it.
3. **Confirm the window policy**: switch the lanes before **2026-12-12T11:00:00Z** (changes the instrument inside the after-window, which the record must state) or after it (leaves the window clean but leaves the fleet cost inside the measurement).

Item 3 is the one with a clock on it.

## Implementation notes (Rowan, after Quinn's answer)

Quinn answered this design on task `f597a4a3` (comment `e30ef0b2`, 2026-12-12T00:51:21Z): shape confirmed
with four corrections, scope confirmed (API endpoint first), window policy confirmed (switch the lanes
before 2026-12-12T11:00:00Z). The endpoint is implemented on the branch named above. Where the answer
and this document differ, the answer wins; the deltas are recorded here.

1. **`attentionOwners` is an array of name strings** (`["Tom"]`), taken from `mapTask`'s own field — not
   the object shape shown in "The contract" above. The queue's `top_attention_owner()` returns `None`
   unless `owners[0]` is a string, so the object shape would silently answer "no owner" for every task.
2. **`approvals` is `mapTaskApproval` output verbatim**, `revokedAt` included, and `workflowGates` is the
   detail route's derived value reused, not restated. A slimmed approvals shape would let a REVOKED
   approval read as approved client-side.
3. **The comment facts match the client's TRIM-then-startsWith rule** (`_comment_texts` -> `strip()` ->
   `lstrip()` -> `startswith()`). Implemented as `starts_with(btrim(body, <client set>), prefix)` — a
   plain `LIKE 'prefix%'` on the raw column is NOT equivalent. **The trim set is Python's
   `str.strip()` set exactly** (ASCII whitespace, U+001C-U+001F, NEL U+0085, NBSP U+00A0 and the
   Unicode space separators; Python 3 does not strip U+FEFF), rendered into the SQL as `chr()` terms
   from the same code-point list the JS reference strips with. It is deliberately NOT JavaScript's
   `trim()` set (`trim()` strips U+FEFF and keeps U+001C-U+001F/U+0085) and NOT an ASCII-only set:
   an ASCII-only SQL set would disagree with the Python client on NBSP-prefixed markers, and
   narrowing the client instead would change the queue's own classifications. The contract is
   therefore stated as parity with the client, not as "ASCII whitespace". A PostgreSQL E-string cannot
   spell this set (`E'\v'` is the LETTER 'v' — there is no `\v` escape), which is why `chr()` is used.
4. **"Last" is the detail route's own order** — `(createdAt asc, id asc)`, last match wins — so the query
   orders `createdAt DESC, id DESC` and takes one row. **The two comment fields are returned whole: no
   truncation.** A truncated delivery comment reads client-side as "no delivery posted" and inverts a
   verdict.

Two additions to the contract in "The contract" above:

- **`title` is in the payload.** The queue reads `task.get("title")` in four places; the contract example
  omitted it.
- **The batch form is deferred.** A `GET /tasks/workflow-projections?ids=...` variant would cut the
  per-task round trips for the global-scan buckets, not the per-task bytes. It is not in this PR.

**Query-bounded derivation.** The facts are derived by two `EXISTS` probes and two
`ORDER BY createdAt DESC, id DESC LIMIT 1` probes; the full thread is never loaded server-side, so the
Neon -> API transfer moves with the query and not only with the response bytes. The gate's marker
comments are loaded with the existing `deliveryEvidenceCommentWhere()` — the same bounded filter the list
route uses — so the gate is derived by the same rule from the same rows.

**Per-lane opt-in (the queue change, which is a separate PR).** The queue script reads one environment
variable at start-up: `TASKS_QUEUE_PROJECTION=1` hydrates every task from the projection endpoint;
unset (or any other value) keeps today's behaviour. Default OFF; each lane opts in by setting that
variable in its own lane definition, so one lane can flip without touching another. One call site, one
switch, revert = unset the variable.
