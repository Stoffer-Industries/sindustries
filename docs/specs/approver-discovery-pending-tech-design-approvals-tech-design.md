---
status: draft
task_id: 1d343dca-ae02-400b-a819-bb69bc642776
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Tech design — the approver's discovery surfaces must select on the approval row, not on the marker comment

**Task:** `1d343dca-ae02-400b-a819-bb69bc642776` — "Approver discovery cannot see pending tech_design approvals (marker-filtered scanner + comment-less projection lane)"
**Task type:** code · **Priority:** high · **Assignee:** Rowan
**Product spec:** n/a — the task record is the spec (its "What / Why / Acceptance Criteria / Deployment note / Out of scope" sections are the product intent).
**Repository:** `Stoffer-Industries/sindustries` (single repo; no other repo in scope)
**Branch:** `task-1d343dca-approver-discovery-pending-approvals` (off `origin/main` @ `8e5564a0`)
**Worktree:** `/Volumes/WD1/worktrees/rowan/task-1d343dca-approver-discovery-pending-approvals`
**Reviewers:** Quinn (blocking — tech design + code review) · Tom (visibility only)

---

## 1. Problem

Two surfaces are supposed to tell the approver **which tasks are waiting for a `tech_design` approval**.
Both of them decide membership by asking a different question than the one the gate asks:

> "Does this task carry a `[tech-design]` marker comment?"

The gate asks:

> "Does this task hold a structured `tech_design` approval row in state `pending`?"

The marker is the **artefact** the gate demands; the approval row is the **state** the gate is in.
Filtering a population by the artefact the gate demands deletes, by construction, exactly the
population the gate is stuck on. The set is empty because it was defined away — and both surfaces
report that emptiness as a fact.

### 1.1 The two filters

**(a) The detail-route scanner** — `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py:189-205`:

```python
candidates = [t for t in list_tasks(base, statuses) if needs_tech_design_review(t)]
tasks = [fetch_task_detail(base, t["id"]) for t in candidates]
pending = []
for task in tasks:
    url = tech_design_url(task)
    if not url:            # <-- line 194-195: a task with NO marker is skipped
        continue
    if tech_design_approved(task):   # <-- line 196-197: only now is the approval row read
        continue
```

`tech_design_url()` reads `task["comments"]`. A task that holds a **pending** approval and has no
marker comment is dropped at line 194 — **before** the approval row is ever consulted.

**(b) The queue lane** — `agents/skills/ops/tasks-api/scripts/agent_task_queue.py:1113-1126`:

```python
task = _task_detail(base, summary["id"])
url = pending_approvals.tech_design_url(task)
if not url or pending_approvals.tech_design_approved(task):   # <-- line 1115: same marker-first filter
    continue
```

In the mandated lane (`TASKS_QUEUE_PROJECTION=1`) `_task_detail()` (`:714`) hydrates from the compact
workflow projection (`:741 _projection_enabled()` → `:750 _projected_task()`), and that payload
**carries no `comments` key at all** — the projection replaces the thread with five derived facts
(`:233-260 _projection_texts()`: `hasTechDesign`, `hasTechDesignWaiver`, the delivery/progress
markers). So `tech_design_url()` is `None` for **every** task in the projection lane, and the
filter at `:1115` drops **every** task: `techDesignApprovals` is structurally empty.

### 1.2 Measured evidence (production, live this pass — 2026-12-13T01:1xZ)

| Check | Result |
|---|---|
| Feature/code candidates in active statuses (`open`, `ready`, `doing`, `acceptance`) | **102** |
| Of those, `tech_design` approval row in state **`pending`** (all owner **Quinn**) | **47** |
| Of those 47, tasks that carry a `[tech-design]` marker comment | **0** |
| `tech_design` approval **`approved`** | 52 |
| `tech_design` approval **`revoked`** | 0 (in active statuses) |
| Candidates with no `tech_design` row at all | 3 |
| Pending set by status | 45 `open`, 2 `doing` |
| Pending set by assignee | 41 `Rowan`, 6 unassigned |

**Two more facts about the population, both measured the same way:**

- **The pending set is OLD.** The Tasks API seeds the `tech_design` approval row when the task is
  created (task `1d343dca`: task `createdAt 00:52:04.738Z`, approval row `createdAt 00:52:04.772Z`),
  so a row still in state `pending` has been awaiting approval **since the task was created** —
  38 of the 47 have been in that state since **2026-11-24** (19 days), 2 since 2026-11-08, 2 since
  2026-11-15, 2 since 2026-11-22, 2 since 2026-12-08, 1 since today. No pending row carries a
  `revokedAt`. These are not fresh requests: they are a **backlog**, invisible to both surfaces.
- **The census must state its filter, because two readers can disagree by 24.** The task record and
  Quinn's 14:2x retro row both record this population as **23 pending / 75 approved**; this design's
  live measurement over the same 102 candidates, keyed on the approval row's `state`, reads
  **47 pending / 52 approved / 3 with no row** (the 99 rows + 3 = 102 candidates reconcile
  exactly, and no row changed state in between — every pending row's `updatedAt` equals its
  `createdAt`). The two numbers therefore come from two different **filters**, not from a moving
  population. This is precisely the defect AC6 exists to prevent: **a census that prints a
  population without printing the filter it applied is a number nobody can reconcile.** The
  implementation must print the filter, the candidate set, the kept set and the omitted count in
  one block, so two readers can compare like with like.

**Both surfaces report the opposite of the truth, in the same breath:**

```
$ python3 agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py
No feature/code tasks pending tech-design approval (102 checked).        # exit 0

$ TASKS_QUEUE_PROJECTION=1 python3 agents/skills/ops/tasks-api/scripts/agent_task_queue.py --assignee Quinn --json
techDesignApprovals: []      taskProjectionOmissionCount: 0      taskProjectionDegraded: null
```

47 tasks are waiting on Quinn's approval. Neither surface can see one of them.

### 1.3 The cheapest end-to-end proof

Task `1d343dca` **is itself** in the pending set: it holds a pending `tech_design` approval owned by
Quinn (approval row `2322d15f`, created `2026-12-13T00:52:04.772Z`) and has **no** `[tech-design]`
marker comment — the lobster said so itself at `2026-12-13T00:52:31.675Z`:

```
[code-task-tech-design-checklist]
Missing task comment `[tech-design] <url>` or `[tech-design-not-required] <reason>`.
```

After the fix, `1d343dca` **must** appear in the pending set. That is the cheapest possible proof
that the fix works: the task that describes the bug is one of the rows the bug hides.

### 1.4 The adjacent failure mode the same bug causes

The gate complaint above is not cosmetic. A pending `tech_design` approval whose marker is missing
is a task whose implementer believes the design is with the approver, while the approver's queue
says there is nothing pending. The two surfaces disagree in the direction that **loses work**:
the implementer waits, the approver is not told. `9fe43d8f` has been in exactly this state since
`2026-12-12T17:20:46Z` (Quinn: "Rowan acts next: post `[tech-design] <blob URL>`"), and this task
records the marker post on `9fe43d8f` as **out of scope** — for *this* task. The discovery lane
that would have surfaced it is the thing being fixed here.

---

## 2. Source of truth — and the boundary this task must not cross

**The natural source of truth is the API-owned approval resource**
(`TaskApproval` rows of type `tech_design`, state `pending`/`approved`/`revoked`). It is:

- already the **sole gate source** shared by the queue and the feature-task Lobster
  (`agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py` module docstring:
  "comments are audit/context only, while `task.approvals` is the sole gate source");
- carried **verbatim** by both task payloads the discovery lanes read — the detail route
  (`GET /tasks/:id`) and the compact workflow projection
  (`services/tasks-api/src/routes/tasks/_workflowProjection.ts:347` → `approvals: mapped.approvals`);
- **not** a UI concern, **not** a database-schema concern (no migration), and **not** a
  per-agent state file.

The marker comment is **not** a source of truth and must not become one: it is a human-readable
pointer to the artefact, and it is missing precisely when the discovery surface matters most.

**Ownership boundary:** the Tasks API owns the approval state; the two discovery scripts are
**read-only consumers** of it. Nothing in this design writes an approval, a task, or a comment to
the API — the scripts only *read* and *report*. The only write in this task is the repo (scripts,
tests, fixtures, docs).

**Service boundary:** no `services/` file is touched. Both fix sites are under `agents/`, and the
platform's Fly deploy trigger is path-filtered on `services/` — so **this work creates no Fly
release and needs no `2026-12-13T13:28:45Z` merge hold** (that hold belongs to `#1218` / `#1214`,
which do touch `services/`). No `.openclaw/` change is needed either: the queue's projection lane
is already enabled by `TASKS_QUEUE_PROJECTION=1` in the lane definition, and this design changes
no lane definition.

---

## 3. Fix shape — one selection predicate, two surfaces

The bug is a **second source of truth** problem: the scanner and the queue each re-implement
"who is pending" slightly differently, and both are wrong in the same way. The fix must not
produce two new correct implementations that can drift apart again — it must produce **one**
predicate that both surfaces call.

### 3.1 The shared predicate — `pending_tech_design_approvals.py`

Add to the existing shared module (the queue already imports it as `pending_approvals`, so the
dependency direction is unchanged and no new import edge is created):

```python
TECH_DESIGN_APPROVAL_TYPE = "tech_design"

def tech_design_approval(task: dict) -> dict | None:
    """The structured tech_design approval row for this task, if it has one."""

def tech_design_pending(task: dict) -> bool:
    """True iff the task holds a tech_design approval row in state 'pending'.

    Reads task["approvals"] only. Works unchanged on the DETAIL payload and on
    the PROJECTION payload, because both carry `approvals` verbatim. Never reads
    `comments` — the marker is not a source of truth (section 2).
    """

def tech_design_marker_present(task: dict) -> bool:
    """True iff a [tech-design] marker comment exists.

    Detail lane: a comment starting with the marker tag.
    Projection lane: the projection's `hasTechDesign` boolean.
    The URL itself is available only in the detail lane.
    """

def pending_tech_design_record(task: dict) -> dict | None:
    """One row of the pending set, or None when the task is not pending.

    Membership is decided by `tech_design_pending` ALONE. The marker and its
    URL are display fields.
    """
```

`pending_tech_design_record()` returns the record shape both surfaces publish:

```python
{
  "id": ..., "title": ..., "status": ..., "assignee": ...,
  "approvalOwner": "Quinn",      # the owner of the pending row, reported not filtered
  "hasDesignMarker": bool,       # display refinement
  "techDesignUrl": str | None,   # display refinement; None in the projection lane
}
```

### 3.2 The scanner (`pending_tech_design_approvals.py::main`)

Replace the marker-first filter with an approval-first filter:

```python
candidates = [t for t in list_tasks(base, statuses) if needs_tech_design_review(t)]
tasks = [fetch_task_detail(base, t["id"]) for t in candidates]
pending = []
for task in tasks:
    record = pending_tech_design_record(task)   # membership <- approvals
    if record is None:
        continue
    pending.append(record)
```

`tech_design_approved()` stays as the guard for AC2, but it is now a **redundant** guard: a task
whose approval is `approved` or `revoked` is not `pending`, so it cannot be selected. The
predicate is the single decision point; the old helper remains for any other caller.

**The census (AC6).** The empty case currently prints `No feature/code tasks pending tech-design
approval (102 checked).` — a line that is indistinguishable from "the field was not read", and
which does not say which filter produced it. The new output states the population it searched,
**the filter it applied**, the set it kept and the set it omitted, on **every** run, pending or not:

```
census: filter = taskType in (feature, code) AND status in (open, ready, doing, acceptance)
        AND approvals[] contains a tech_design row with state = 'pending'
  102 feature/code candidates in active statuses
   47 pending tech_design approval(s); 52 approved; 0 revoked; 3 with no tech_design row
    0 omission(s); 47 with no [tech-design] marker (URL unavailable)
```

and the "nothing pending" case still prints the census block, so "none pending" can never be
confused with "the field was not read" — and two readers can always reconcile a number, because
the filter travels with it.

### 3.3 The queue lane (`agent_task_queue.py::fetch_pending_tech_design_approvals`)

Same predicate, same record shape:

```python
for summary in candidates:
    task = _task_detail(base, summary["id"])     # detail OR projection payload
    record = pending_approvals.pending_tech_design_record(task)
    if record is None:
        continue
    approvals.append(record)
```

Because `_task_detail()` is memoised per pass (`_TASK_DETAIL_CACHE`, `:714-739`) and the classifier
already hydrates the same tasks, **this adds no new HTTP calls** — it is a filter over payloads the
pass has already paid for.

In the projection lane the record's `techDesignUrl` is `None` and `hasDesignMarker` comes from
`hasTechDesign`. That is the whole point: **the queue must not need `comments` to decide
"pending"** (AC3).

### 3.4 The envelope and the agent-key gate (decision needed — see §8 D1)

`agent_task_queue.py:1681` computes the set only for Quinn's lane:

```python
approvals = fetch_pending_tech_design_approvals() if agent_key == "quinn" else []
```

and publishes it at `:1582` as `"techDesignApprovals"`. With the fix, the set is correct **when it
is computed**; the gate still decides **who sees it**. See §8 D1 for the recommendation and the
alternative.

---

## 4. Call sites and files touched

| File | Change | AC |
|---|---|---|
| `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py` | shared predicate (§3.1); approval-first filter in `main()`; census line; omission count | AC1, AC2, AC4, AC6, AC7 |
| `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` | queue filter uses the shared predicate; envelope (see D1) | AC3, AC7 |
| `agents/skills/ops/tasks-api/scripts/fixtures/` (**new**) | recorded wire fixtures (detail + projection payloads), de-identified | AC5 |
| `agents/skills/ops/tasks-api/scripts/test_pending_tech_design_approvals.py` (**new**) | fixture-driven tests for the predicate and the scanner | AC1, AC2, AC4, AC5, AC6 |
| `agents/skills/ops/tasks-api/scripts/test_agent_task_queue.py` | parity test: queue lane set == scanner set on the same fixture | AC3, AC5 |
| `docs/systems/tasks.md` | the discovery contract: approval row = truth, marker = pointer | AC6, AC7 |

No `services/` file. No `.openclaw/` file. No migration. No new dependency.

---

## 5. Test plan — AC-by-AC verification matrix

**Fixture discipline (AC5, and the lesson from task `0d017d05`):** every test below consumes a
**recorded wire payload** — the JSON the server actually returns, committed as a file and parsed
with `json.loads` — never a dict built in-process. A test that builds its own input certifies the
function, not the wire. The fixtures are **de-identified**: task ids become deterministic
synthetic **uuid5-shaped** uuids, titles/assignees become placeholder names, and every array that
the property under test needs to be non-empty stays non-empty (non-emptiness **is** the property
under test in AC1/AC2). Wire shape, key presence, uuid format and value types are preserved.

The fixtures are recorded from the live routes and frozen:
`GET /tasks/:id` (detail) and `GET /tasks/:id/workflow-projection` (projection). Both payloads
already carry `approvals`; the detail payload carries `comments`, the projection payload does not.

| AC | Requirement | Verification | Layer |
|---|---|---|---|
| **AC1** | The scanner lists EVERY active feature/code task whose `tech_design` approval is `pending`, marker or not | Fixture with ≥1 pending-and-no-marker task (including a synthetic `1d343dca`) → the scanner's set contains it. Live proof: run the scanner against production; **47** rows appear, and `1d343dca` is among them | unit (fixture) + **live run against production** |
| **AC2** | Never list a task whose approval is `approved` or `revoked` | Fixture carrying approved + revoked + pending rows → the set is exactly the pending ones; a live run shows `0 approved` / `0 revoked` in the census | unit (fixture) + live census |
| **AC3** | The queue lane (`TASKS_QUEUE_PROJECTION=1`) reports the SAME set as the detail-route scanner | Parity test: the same fixture is fed to both surfaces → identical id sets; and the projection fixture (no `comments` key) still yields the pending set | unit (fixture, both lanes) |
| **AC4** | A marker comment, when present, is reported as the design URL; its ABSENCE never removes a task | Fixture A: pending + marker → record carries the URL and `hasDesignMarker: true`. Fixture B: pending, no marker → record present, `techDesignUrl: null`, `hasDesignMarker: false` | unit (fixture) |
| **AC5** | The fix ships with a test that consumes a real wire payload shape | The fixtures are committed JSON files parsed with `json.loads`; the test asserts it is reading a file, and a fixture that does not parse fails the test | unit (fixture) |
| **AC6** | A printed census states the population searched | The scanner prints the census on every run, including the empty case, and states **the filter it applied** as well as the candidate count, the kept count and the omission count (two readers of the same population disagreed by 24 on 2026-12-13 because neither census printed its filter — see §1.2); a test asserts the census block carries all four numbers | unit (fixture) + live run |
| **AC7** | `taskProjectionOmissionCount` / `taskProjectionDegraded` stay correct; the scan reports its omission count on every run | A task whose payload cannot be read is counted as an omission and the count is printed next to the pending count; the queue's omission counters are unchanged by the selection change (a unit test pins the counters' behaviour on an unreadable payload) | unit (fixture) + live run |

**E2E coverage:** AC1–AC4 have a user-visible face (Quinn reads the approval queue; the
implementer reads the gate complaint). The honest E2E is the **live production run** of both
surfaces, which is recorded in the PR body as evidence; the scanner has no browser surface, so no
Playwright-level E2E is planned. The fallback layer for the wire shape is the recorded-fixture
unit test, which is the same discipline the server's own
`services/tasks-api/test/workflow-projection.test.ts` uses.

**Quality gates (the real CI jobs):**
`python-workflow-tests` (`.github/workflows/ci.yml:109-138`) — it runs
`python -m unittest discover -s agents/skills/ops/tasks-api/scripts -p 'test_*.py'` (line 133), which
is where the new tests live. `tasks-api tests (unit + db integration)` (`ci.yml:295-352`) must stay
green **because no `services/` file changes** — if it moves, the change was not what this design
says it is.

---

## 6. Milestones

- **M1 — the shared predicate + the scanner fix.** `pending_tech_design_approvals.py`: predicate
  functions, approval-first filter, census line, omission count; the de-identified detail +
  projection wire fixtures; `test_pending_tech_design_approvals.py`. *Covers AC1, AC2, AC4, AC5,
  AC6, AC7.* **Ships as its own PR** — it is the half that makes the population visible, and it is
  independently valuable (the scanner alone is what Quinn reads).
- **M2 — queue-lane parity.** `agent_task_queue.py`: the same predicate, the same record shape,
  and the envelope decision (D1) with its test; the parity test against the scanner.
  *Covers AC3.* **Ships in the same PR as M1** if D1 is resolved before implementation starts;
  otherwise M1 merges alone and M2 follows (the M1 PR alone already removes the "nothing pending"
  lie from the scanner, which is the half that loses work).
- **M3 — documentation.** `docs/systems/tasks.md`: the discovery contract — *the approval row is the
  truth, the marker comment is a pointer, and a discovery surface that filters by the pointer
  reports a set defined away.* *Covers AC6, AC7.* Ships with M1/M2 (docs-only commits ride in the
  same PR).

**Never a tech design and an implementation in the same pass** — this document is the design; the
implementation starts only after Quinn grants the structured `tech_design` approval, and the
Lobster promotes the task to `doing`.

---

## 7. Risks and trade-offs

| Risk | Assessment | Mitigation |
|---|---|---|
| **The fix makes a large pending set visible at once (47 tasks).** Quinn's approval queue goes from empty to 47 rows. | Real, and it is the point — but it is a *reporting* change, not a state change. No approval is granted, revoked, or re-created by this work. | The census states the population; the set is read-only; the change lands in a PR that says so in its body. Expect Quinn to want a triage order — the set carries `status`, `assignee` and `approvalOwner` for exactly that. |
| **A surface that reports 47 rows may be read as "47 tasks need action from me."** | The pending set is *Quinn's* queue; the other 46 are other implementers' designs. | The record carries `assignee` and `status`; the census names the population. D1 (below) decides whether every lane sees the full set. |
| **The scanner's per-task detail hydration (102 calls) is slow** (~40 s live). | Pre-existing; unchanged by this design. | Out of scope. The set does **not** need the URLs to be correct — if the URLs become too expensive, the enrichment step can be dropped without touching membership. Recorded here so a later pass does not mistake it for a blocker. |
| **Two surfaces, one predicate.** A second implementation could drift again. | The design makes the shared predicate the only decision point; both surfaces call it. | The parity test (AC3) fails loudly if the two surfaces ever disagree. |
| **The projection lane cannot see the design URL** (no `comments`). | Accepted: the URL is a display refinement (AC4), never a membership condition. | The record reports `techDesignUrl: null` + `hasDesignMarker` from the projection's `hasTechDesign` boolean. |
| **The fix does not repair the 47 tasks' markers.** | Correct and in scope: the marker post is the implementer's action, and this task's own record puts `9fe43d8f`'s marker post out of scope. | The discovery lane now *surfaces* them; each implementer posts its own marker. |
| **Approval state can change between the list call and the hydration.** | Same race that exists today. | The census reports the scanned-at time; membership is a point-in-time read, and the approval row is re-read per task. |

---

## 8. Decisions — recorded, with the recommendation

**D1 — who sees the pending set in the queue envelope.** `agent_task_queue.py:1681` computes the
set only for Quinn's lane. The set is now *correct* when computed, but the gate still decides who
sees it, and the same "defined away" pattern is what this task exists to kill.

- **Recommended (A):** compute the set in **every** lane and publish it as `techDesignApprovals` in
  the envelope of all lanes, dropping the `agent_key == "quinn"` gate. Cost: the set is computed
  from payloads the pass already hydrated (memoised `_task_detail`), so there is **no extra HTTP
  call**; the envelope grows by ≈47 rows (~7 KB on a ~44 KB envelope). This satisfies AC3 literally
  in every lane and makes "there are 47 designs waiting on Quinn" visible to the implementers who
  are waiting on them — which is the population that is currently stuck.
- **Alternative (B):** keep the gate and add `techDesignApprovalsPendingCount` to every lane, with
  the full set only for the approver. Cheapest, and it keeps the approver's worklist private to
  the approver — but a non-approver lane then still cannot name the tasks, which is half of the
  complaint.

Quinn picks A or B. **The implementation waits for this one decision**, because it changes the
envelope contract and the queue's own docs.

**D2 — should the scanner keep the URL enrichment?** Keeping it costs one detail fetch per
*pending* task (47 today). Dropping it makes the scanner one list call (membership only) and
reports `techDesignUrl: null` for everything. **Recommendation: keep it** — a URL is what makes the
list actionable for a human, and the cost is bounded by the pending set, not by the candidate set.

**D3 — scope of `needs_tech_design_review`.** Unchanged (feature/code tasks, or the
`feature-factory` tag). It defines *whose* approvals are in scope, not *whether* an approval is
pending, and the task does not ask to change it.

---

## 9. Open questions

1. **D1 above** — the one decision that blocks implementation.
2. Should the pending set be **ordered** for the approver (by status, then age of the approval
   row)? The current contract is unordered. Not required by any AC; proposed as a follow-up, not
   in this PR.
3. `9fe43d8f`'s marker post is **out of scope for this task** but is still owed by Rowan
   (Quinn released it to me at `2026-12-12T17:20:46Z`). It is a separate action, on a separate
   branch (`task-9fe43d8f-degraded-startup`, worktree already created). This task's discovery fix
   will make it *visible*; posting it is a different write.

---

## 10. Out of scope

- Posting the `[tech-design]` marker on `9fe43d8f` (Rowan's action; explicitly out of scope per
  the task record).
- Granting, revoking, or otherwise changing any `tech_design` approval, for any task, including
  this one.
- Changing the gate's own acceptance of a description-embedded design.
- Any `services/` change (no Fly release, no merge hold).
- The `IMPLEMENTER_DOING_CAPACITY` question (task `0d017d05`, separate branch and PR).
