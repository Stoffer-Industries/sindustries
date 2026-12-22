---
status: draft
task_id: b1316ee5-3645-4171-a10d-a4592402ec00
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Tech design — ship `hasResearchVerdict` in the compact task projection

**Status:** draft — awaiting Quinn's structured `tech_design` approval.

| | |
|---|---|
| Task | `b1316ee5` — Ship `hasResearchVerdict` in the compact task projection so the queue can see a posted research verdict |
| Repo | `Stoffer-Industries/sindustries` |
| Service | `services/tasks-api` (the API owns the task/comment domain; the queue script is a client) |
| Branch | `task-b1316ee5-has-research-verdict` |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-b1316ee5-has-research-verdict` |
| Base | `origin/main` @ `ee44fc0a` |
| `.openclaw` changes | none — no agent, workflow, cron or skill behaviour change; the fix is inside the sindustries repo |
| Parent | `89e43146` (PR #1299) — this is the follow-up Quinn carved out of that design ("client-only core slice now, this fact as its own task") |

## 1. Problem

The queue's compact projection path hydrates a task from
`GET /tasks/:id/workflow-projection` instead of the full detail route. That
projection ships the comment-derived facts the queue acts on —
`hasTechDesign`, `hasTechDesignWaiver`, `hasDeliveryMarker`, `techDesignRef`,
`latestProgressComment`, `latestDeliveryComment` — but it ships **no**
`hasResearchVerdict` fact.

The client already knows how to read the fact if the server ships it
(`agents/skills/ops/tasks-api/scripts/agent_task_queue.py`, `_facts_from_projection`):

```python
"hasResearchVerdict": (
    bool(projection.get("hasResearchVerdict"))
    if "hasResearchVerdict" in projection
    else None
),
```

The `None` is the tri-state "**cannot see**" value, distinct from `False`
("not posted"). The reason string is written so it never asserts an absence
the path never checked (PR #1299 review, finding 2). Because the compact
projection never ships the fact, the compact path always lands on `None` and
the queue's research branch can only say the hedged reason:

> research task: if a `[research-verdict]` comment is posted, close the task by
> setting status to done; otherwise produce the deliverable named in the task
> description …

The **outcome is still correct** — the agent reads the comment thread and
closes the task — but the **reason is stale**, and a stale reason is what the
queue's classification quality is measured on. The detail path can say
"research verdict is posted; close the task by setting status to done" and the
compact path cannot, for the same task, at the same moment.

This task makes the compact path able to say it too.

## 2. What the source actually says (read, not assumed)

`services/tasks-api/src/routes/tasks/_workflowProjection.ts` (on `origin/main` @ `ee44fc0a`):

- The module header states the **parity rules** the projection must not break.
  Rule 3 is the one that governs this change: *"The comment facts match the
  client's TRIM-then-startsWith rule (`_comment_texts` -> `strip()` ->
  `lstrip()` -> `startswith()`). 'Trim' here means Python's `str.strip()` set
  EXACTLY — see `CLIENT_STRIP_CODEPOINTS`. The SQL and the JS reference are
  rendered from that one list."*
- The client vocabulary is exported from one place (lines 60-63):
  `TECH_DESIGN_TAG`, `TECH_DESIGN_WAIVER_TAG`, `DELIVERY_TAGS`,
  `PROGRESS_TAGS`. **`[research-verdict]` is not among them.**
- `loadWorkflowFacts(taskId, client)` runs **one** `$queryRaw` query that
  derives every fact in the database: two `EXISTS` probes
  (`hasTechDesign`, `hasTechDesignWaiver`) and three `LEFT JOIN LATERAL`
  probes (the latest delivery comment, the latest progress comment, the oldest
  non-empty `[tech-design]` body).
- `loadWorkflowProjection(taskId)` maps the facts into the payload and adds
  `hasDeliveryMarker: Boolean(facts.deliveryId)` — a fact derived from a probe
  rather than probed separately.
- The route is `GET /tasks/:id/workflow-projection` (`services/tasks-api/src/routes/tasks.ts:670`).
- The **detail** route (`GET /tasks/:id`, `tasks.ts:626`) ships the **whole**
  comment thread — `comments: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }`,
  no `where` filter — so the detail path can see every comment, including a
  `[research-verdict]` one.

Client side, `agents/skills/ops/tasks-api/scripts/agent_task_queue.py`:

- `RESEARCH_VERDICT_TAG = "[research-verdict]"` (line 78) — the constant
  already exists on the client.
- `_comment_facts(task)` (line 290) dispatches: a projection-hydrated task
  goes to `_facts_from_projection(task)`; a detail-hydrated task goes to
  `_facts_from_texts(texts)` where the verdict is
  `_has_prefix(texts, (RESEARCH_VERDICT_TAG,))`.
- `_has_prefix` (line 418) is `any(text.lstrip().startswith(prefix) …)`, and
  the texts are already `str(...).strip()`-ed in `_comment_texts`. So the
  client's rule is exactly **"trimmed body starts with the prefix"** — the
  same shape as the server's existing
  `starts_with(btrim(body, CLIENT_STRIP_CODEPOINTS), TAG)`.
- `_projection_carries_facts(projection)` (line 316) detects a
  new-enough server by the presence of `techDesignRef`. It does **not** need
  to change: `hasResearchVerdict` is a fact, not a version marker.

## 3. Scope

**In scope**

- `services/tasks-api`: derive one more comment fact in the existing query and
  ship it on the compact projection.
- The client script's stale comment about the missing fact.
- The parity test that pins the client's copy of the rule to the server's
  expectation table.

**Out of scope**

- No change to the **list** projection (`GET /tasks`, `_summary.ts`). That
  contract is a bounded card payload with a frozen key set
  (`TASK_SUMMARY_KEYS`) and carries **no** comment-derived facts at all — not
  `hasTechDesign`, not `hasDeliveryMarker`. Adding one there would break the
  list contract test for no benefit: the queue reads the compact workflow
  projection per task, not the list rows, for its comment facts.
- No change to the detail route.
- No change to the client's tri-state handling. The `None` fallback stays for
  servers older than this deploy (a client can outlive a server deploy).
- No migration. The fact is derived, not stored.

## 4. Design

### 4.1 One vocabulary, one rule

`[research-verdict]` joins the exported vocabulary in
`_workflowProjection.ts` as `RESEARCH_VERDICT_TAG`, next to the four prefixes
already there. The probe reuses `TRIMMED_BODY_SQL` — the same
`btrim(body, CLIENT_STRIP_CODEPOINTS)` expression every other probe uses — so
the server's notion of "a comment whose trimmed body starts with the tag" is
the client's notion by construction, not by a second copy of the rule.

### 4.2 One more `EXISTS` probe, no extra query

`loadWorkflowFacts` already returns the row of facts in one query. The change
adds one correlated `EXISTS` to that query:

```sql
EXISTS (
  SELECT 1 FROM "TaskComment" c
  WHERE c."taskId" = CAST(${taskId} AS uuid)
    AND starts_with(${TRIMMED_BODY_SQL}, ${RESEARCH_VERDICT_TAG})
) AS "hasResearchVerdict",
```

Cost: one index probe on `TaskComment` per task, the same shape as the two
`EXISTS` probes already there. **No extra round trip** and no change to the
route's query count. The fact is a boolean; the comment body never crosses the
wire — which is the whole point of the projection (task `feb028e2`).

### 4.3 The payload

`loadWorkflowProjection` adds one field next to its siblings:

```ts
hasResearchVerdict: facts.hasResearchVerdict === true,
```

The compact projection's contract is *facts, not prose* (slice 3(c)): a
boolean is the same shape as `hasTechDesign` / `hasTechDesignWaiver` /
`hasDeliveryMarker`. The projection's payload grows by one boolean per task.

### 4.4 The client needs no behaviour change — by design

`_facts_from_projection` already reads `hasResearchVerdict` when the key is
present and falls back to `None` when it is not. So the moment the server
ships the field, the compact path reports `True`/`False` and the queue's
research branch produces the specific reason instead of the hedged one — with
**no client release required**.

This is the intended end state of PR #1299's follow-up: the fact moves to the
side that can see the rows, and the client keeps only the compatibility
fallback.

### 4.5 Ownership boundary

| Question | Answer |
|---|---|
| Natural source of truth | **API-owned contract.** The fact is derived from `TaskComment` rows the API owns; the client cannot see those rows on the compact path, so the client cannot own the fact. |
| Why not compute it in the client? | The compact path ships no comment thread (slice 3c). A client-side rule would be a rule that cannot run — the exact "the reason must never assert a false absence" failure the tri-state exists to prevent. |
| Why not store it? | Derived state with one writer is derived, not stored. A column would need a trigger to stay in sync with the comments, and would be a second source of truth for a fact the query can compute exactly. |
| Is this an interim shim? | No. This **is** the durable boundary: the API computes and ships the fact; the client reads it. There is no follow-up boundary to migrate to. |
| Cross-app contract impact | The compact projection is consumed by `agent_task_queue.py` (the queue), `pending_tech_design_approvals.py`, and `measure-compact-projection-size.py`. All three read it defensively (`.get`), so an added key is additive for them. |

### 4.6 Data model / API contract changes

- **Data model:** none. No column, no table, no migration.
- **API contract:** `GET /tasks/:id/workflow-projection` gains one boolean
  field, `hasResearchVerdict`. Additive; no existing field changes meaning.
  There is no frozen key set for this projection (unlike
  `TASK_SUMMARY_KEYS` for the list route), so the addition is contract-legal
  and the projection's own tests assert individual fields.

### 4.7 Workflow, cron and skill changes

None. The queue's classification logic, the schedule, the Lobster and the
reviewers are untouched. `agents/skills/ops/tasks-api/SKILL.md` and the
`agent_task_queue.py` comments carry a **stale statement** ("the server does
not ship this fact yet") that must be corrected in the same PR, or the next
reader will re-open this task.

## 5. Implementation plan

| # | File | Change |
|---|---|---|
| 1 | `services/tasks-api/src/routes/tasks/_workflowProjection.ts` | Export `RESEARCH_VERDICT_TAG = '[research-verdict]'` beside the other client prefixes. |
| 2 | `services/tasks-api/src/routes/tasks/_workflowProjection.ts` | Add `hasResearchVerdict: boolean` to `WorkflowFactsRow`; add the `EXISTS` probe to the `loadWorkflowFacts` query; add `hasResearchVerdict: false` to the not-found fallback row. |
| 3 | `services/tasks-api/src/routes/tasks/_workflowProjection.ts` | Ship `hasResearchVerdict: facts.hasResearchVerdict === true` in the projection payload. |
| 4 | `services/tasks-api/test/workflow-projection-facts.test.ts` | Extend the shared expectation table with the research-verdict cases (no verdict → `false`; a `[research-verdict]` comment → `true`; a comment whose trimmed body starts with the tag after whitespace → `true`). |
| 5 | `agents/skills/ops/tasks-api/tests/test_projection_fact_parity.py` | Add the **same** cases on the client side, so `_has_prefix(RESEARCH_VERDICT_TAG)` and the server probe are pinned to one table and cannot drift. |
| 6 | `services/tasks-api/test/workflow-projection.test.ts` | Assert the field is present on the payload and is `false` for a task with no verdict comment. |
| 7 | `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` | Update the stale comment above `_facts_from_projection`'s `hasResearchVerdict` branch: the server ships the fact now; the `None` fallback remains for older servers. No behaviour change. |
| 8 | `agents/skills/ops/tasks-api/SKILL.md` | Same stale-statement correction. |
| 9 | `infra/cloud/fly/tasks-api.fly.toml` | Deploy target (AC3). No config change expected. |

**Deliberately NOT in the plan**

- No change to `agent_task_queue.py`'s classification branches. The specific
  reasons (`verdict is True` / `verdict is False` / the hedge) are already
  written; this change only lets the compact path reach the first two.
- No change to the list projection (`_summary.ts`) — see §3.
- No `docs/systems/tasks.md` change: it does not enumerate the projection's
  comment-derived facts today. Verify at implementation time; if the doc gains
  such a list, add the fact to it in the same PR.

**Deployment.** `services/tasks-api` deploys to Fly.io
(`infra/cloud/fly/tasks-api.fly.toml`); there is no migration to order, so the
deploy is a single step after CI is green. The deploy is a **precondition of
AC3**, not of AC1/AC2.

## 6. Test plan — AC verification matrix

| AC | Verification | Layer | Notes |
|---|---|---|---|
| **AC1** — the compact summary projection ships a `hasResearchVerdict` boolean computed from the same rows and the same `[research-verdict]` prefix the detail route uses | `workflow-projection-facts.test.ts` (server expectation table) + `workflow-projection.test.ts` (field present, `false` when no verdict comment) | integration (server) | The server probe must use `TRIMMED_BODY_SQL` and the exported tag, so it is the client's trim-then-startsWith rule by construction. A unit test that calls the probe with a whitespace-prefixed tag proves the trim rule, not just the happy path. |
| **AC2** — the queue's projection path and its detail path agree on `hasResearchVerdict`, with and without a posted verdict | `test_projection_fact_parity.py` (client) pinned to the **same** table as `workflow-projection-facts.test.ts` (server) | cross-implementation parity (client + server) | This is the layer that catches the drift this repo already has a harness for. It must cover **both** directions: a task with a posted verdict (`True` on both paths) and a task without one (`False` on the detail path; `False` on the projection path once the server ships the fact). |
| **AC3** — the change is deployed and the live projection shows the fact | Deploy `services/tasks-api` to Fly.io, then `GET /tasks/:id/workflow-projection` for a task that carries a `[research-verdict]` comment and read `hasResearchVerdict: true` | live probe (manual, post-deploy) | Not a unit test: it is a statement about production. Record the task id, the projection payload and the deploy commit as the evidence, the way `docs/ops/evidence/*.json` records the sibling probes. Also re-run the queue (`TASKS_QUEUE_PROJECTION=1 … agent_task_queue.py --assignee Rowan --json`) and confirm the research branch now produces the **specific** reason for a research task whose verdict is posted. |

**E2E coverage.** AC1-AC2 are API-contract facts with no user-visible app
flow — the consumer is a CLI script, not a UI. An E2E browser test would be
disproportionate and would not test the rule; the integration + parity layers
above are the right ones. AC3 is a live probe, recorded as evidence.

**Regression guard.** The projection's payload grows by one boolean per task.
`agents/skills/ops/tasks-api/scripts/measure-compact-projection-size.py`
measures the compact payload size; run it after the change and record the
delta. One boolean per task is negligible next to the thread it replaces, but
the measurement should exist rather than be assumed.

## 7. Open questions and risks

| # | Item | Why it is open | Who resolves it |
|---|---|---|---|
| 1 | Should the compact projection also ship the verdict's **text** (the one-line verdict), so the queue can print it without the thread? | Out of scope here, and deliberately: slice 3(c) removed comment bodies from the projection because they are the egress. Shipping a verdict's text would re-open that. If a reader later needs the verdict itself, that is a separate, deliberately bounded decision. | Rowan, if a concrete reader appears |
| 2 | Do the legacy projection path and the compact path need the same fact? | The legacy path (`_facts_from_texts(texts, research_verdict_visible=False)`) rebuilds texts from a projection that never carried the thread, so it reports `None` by construction. It is a legacy path and stays `None`. | No action |
| 3 | Does the list projection need the fact? | No: the list contract is a frozen card payload with no comment-derived facts at all. If a board card ever needs it, that is a list-contract change, not this one. | No action |
| 4 | Risk: the server ships the field, but a client's **older** copy of `agent_task_queue.py` sees a key it does not know. | Low: the client reads `.get()` on named fields and ignores unknown keys; the projection has no strict key set. The client's own `None` fallback covers the reverse order (new client, old server). | — |
| 5 | Risk: the trim rule drifts between the SQL probe and the Python client. | Mitigated by construction (one `CLIENT_STRIP_CODEPOINTS` list) and pinned by the parity harness (AC2). A future change to the whitespace set must change both sides or the parity test fails. | — |
| 6 | Risk: the deploy lands and the queue's reason strings change for research tasks — could that look like a classification regression? | Expected and intended: the specific reason replaces the hedge for the same task. The classification stays `ACTIONABLE`; only the reason text sharpens. | — |

## 8. Appendix — the AC text (for reference)

- [ ] AC1: The compact summary projection ships a `hasResearchVerdict` boolean computed from the same rows and the same `[research-verdict]` prefix the detail route uses.
- [ ] AC2: The queue's projection path and its detail path agree on `hasResearchVerdict` for a task with and without a posted verdict.
- [ ] AC3: The change is deployed and the live projection shows the fact.

> The AC checkbox lines above are reproduced from the task description for
> reference only. **They are not ticked here** — the acceptance checkboxes are
> Tom/QA's gate, applied on the task, never in a docs-only commit. Per the
> tech-design skill, this matrix lives in this document and the AC checklist
> does **not** go into any PR body from this branch.
