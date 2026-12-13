# Tech design — `1d2143a2`: the work-queue client silently truncates the gate queue at its default limit

- **Task:** `1d2143a2-90d2-4051-9532-12da00f73d66` — *fix(tasks-api): the work-queue client silently truncates the gate queue at its default limit* (taskType `code`, priority `high`, assignee Rowan, created `2026-12-13T02:20:55.091Z`).
- **Branch:** `task-1d2143a2-work-queue-client-pagination`
- **Worktree:** `/Volumes/WD1/worktrees/rowan/task-1d2143a2-work-queue-client-pagination`
- **Base:** `origin/main` @ `8e5564a0`
- **Repos:** `Stoffer-Industries/sindustries` (monorepo). **File scope: `agents/` only.**
- **Product spec:** none — this is a `code` task; no `**Spec:**` line is required and none exists.
- **`.openclaw` changes:** none planned. The fix lives in a tracked skill script inside the repo (`agents/skills/ops/tasks-api/`), not in `~/.openclaw/`, so no `.openclaw` write and no attention-owner routing is needed. If implementation uncovers a runtime/config change, it is routed to Quinn at `attentionOwners[0]` before it is made (WORKFLOW.md `.openclaw` boundary).
- **Deployment impact:** none. No `services/` file is touched, so the path-filtered Fly deploy trigger does not fire. The armed AC1 capture (`2026-12-13T13:28:45Z`) is **not** disturbed by this branch. No merge hold is needed for that reason.

---

## 1. The defect, as measured

Quinn measured this live on production at `2026-12-13T02:2xZ`. The numbers below are his, reproduced here verbatim as the baseline this design must be reconciled against:

| Read | Default limit | Full population | Invisible |
|---|---|---|---|
| `GET /tasks?workflowGateOwner=Tom` | 20 rows | 31 rows | **11** |
| `GET /tasks?status=open` | 20 rows | 50 rows | **30** |
| `GET /tasks?assignee=Quinn&status=open` | 10 rows | 10 rows | 0 — **not** truncated |

The route orders `createdAt DESC`, so truncation drops the **oldest** tasks first — precisely the work a gate queue exists to surface. The oldest hidden gate task is `87744315`, created **2026-03-06** (*"At parking skill"*), i.e. ~9 months old and never in Tom's queue.

**Why it was invisible:** Quinn's own lane (`assignee=Quinn&status=open`) sits at 10 rows, under the default cap of 20. The one lane the operator reads every day returned a clean, complete-looking answer, and that clean answer certified the belief that the default limit was sufficient.

**The cost is not hypothetical.** This lane's census family has already produced three incompatible numbers for one population — *23 pending / 47 pending / 22 pending* — because **rows**, **tasks** and **pages** were compared as if they were one thing. A truncated read cannot be reconciled with anything, because the reader does not know it is truncated.

---

## 2. Root cause (read side only)

### 2.1 The client throws the cursor away

`agents/skills/ops/tasks-api/tasks_api_client.py:307` — `list_tasks()`:

```python
params = {"limit": str(limit)}
...
resp = api_request("GET", base, path)
if isinstance(resp, dict) and "data" in resp:
    return resp["data"] if isinstance(resp["data"], list) else []
return []
```

The response envelope is `{ data: [...], page: { limit, nextCursor, hasNextPage } }`. The client sends `limit`, then returns `resp["data"]` and **drops the `page` envelope entirely** (`tasks_api_client.py:359-361`). Every filtered read through this function is silently truncated at the caller's default limit of 20, and nothing in the return value says the list was incomplete.

The default `limit: int = 20` at `tasks_api_client.py:308` is the *page size*, but because the cursor is dropped it silently becomes the *population size*.

### 2.2 The server is already correct

`services/tasks-api/src/routes/tasks.ts:440-530` paginates properly: `orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]`, `take: limit + 1`, and it returns `page.nextCursor` / `page.hasNextPage`. **The server needs no change for the truncation defect.** The cursor already exists and is already correct.

### 2.3 The sibling defect: the same reader re-emits rows across pages

`agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py:126-156` is the one place in `agents/` that *does* follow the cursor. It is still wrong, in the opposite direction: it appends page rows without de-duplicating.

```python
page = response.get("data") or []
out.extend(page)          # <-- no id-level de-duplication at the boundary
```

Quinn measured it today: **6 pages, 573 rows, 365 distinct tasks** — 208 duplicated rows. The mechanism is visible in the server source. In the gate-narrowing path the response cursor is the **last emitted** row:

```ts
nextCursorSource = emitted.at(-1)?.row ?? lastScanned;
```

while the server's internal scan position advanced past the **last scanned** row (`batchCursor = { createdAt: lastScanned.createdAt, id: lastScanned.id }`). The next request therefore re-reads everything between the last emitted row and the last scanned row, and re-emits the survivors of that band. A follower must de-duplicate by `id` at the paginator boundary or it will count the same task twice.

This server-side cursor/source mismatch is **out of scope** (it is a `services/` change, and `services/` is out of scope for this task — see §6). It is filed here as a separate finding (§8, F2).

### 2.4 The second bound a consumer must respect

`MAX_FILTER_BATCHES = 10` (`services/tasks-api/src/routes/tasks.ts:60`) bounds how many DB batches the server scans *per page* when it is narrowing by gate owner. When the bound is hit with a short page the server logs:

```
[tasks] workflowGateOwner narrowing reached the batch bound
```

and still returns `hasNextPage: true` with a cursor that advances past the scanned rows.

**Rule:** *short page ≠ exhausted.* A client must follow `hasNextPage` / `nextCursor` and must never use "the page came back short" as a stop condition. Exhaustion is `hasNextPage === false`; anything else is "more to read". A client that stops on a short page truncates a **different** population (the gate-narrowed one) than the one it truncates today.

### 2.5 Who is affected

`git grep "list_tasks(" -- agents/` — the filtered-read consumers:

| Consumer | Call | Effect of the defect |
|---|---|---|
| `agent_task_queue.py:780` `fetch_agent_tasks` | `limit=50, status=ACTIVE_STATUSES, assignee=` | assignee lanes over 50 tasks are truncated (silent) |
| `agent_task_queue.py:792` `fetch_workflow_gate_owner_tasks` | `limit=200, status=ACTIVE_STATUSES, workflow_gate_owner=` | **the mandated lane**; over 200 rows it truncates silently |
| `agent_task_queue.py:866` `_fetch_attention_owner_tasks` | `limit=200, …, attention_owner=` | same, for the attention stack |
| `agent_task_queue.py:1108` `fetch_pending_tech_design_approvals` | `pending_approvals.list_tasks(base, ACTIVE_STATUSES)` | inherits the 573/365 duplication (§2.3) |
| `tasks_api_client.py:540-541` (CLI `list`) | `limit=args.limit`, `limit=10, status="open"` | the 10-row call is *under* the cap — it is correct today, and stays correct |
| `agents/workflows/bookmarks/scripts/lobster_list_curate_candidates.py:74` | `limit=500` | safe today (under the 500 cap of the server) |
| `agents/workflows/content-tasks/run.py:111`, `capacity_transition.py:17` | `limit=…` | truncated if the population exceeds the limit |
| `agents/workflows/feature-task/run.py:188`, `lobster_create_tasks_from_*.py` | `limit=…` | truncated if the population exceeds the limit |

**The fix belongs in the library, not in ten call sites.** Every one of these is fixed by one change to `list_tasks()`; fixing them individually would be the same second-source-of-truth mistake as `1d343dca`.

---

## 3. Shape — one paginator, one completeness contract

**ONE read primitive in `tasks_api_client.py`, consumed by every filtered read.** Three layers:

### 3.1 `list_tasks_page(...)` — one request, envelope intact

Returns `(rows, page_meta)` — the raw `data` rows plus `{ limit, nextCursor, hasNextPage }`. This is the only place that builds the query string and reads the envelope. Nothing else in `agents/` may parse `page` itself.

### 3.2 `list_tasks_complete(...)` — the whole population, with its facts

Returns a `TaskReadResult` carrying the rows **and** the completeness facts AC2 requires:

| Field | Meaning |
|---|---|
| `rows` | the population, de-duplicated by `id`, in server order |
| `rows_read` | raw rows read across all pages (before de-dup) — the "573" number |
| `distinct_tasks` | unique `id`s — the "365" number |
| `pages_read` | number of HTTP pages fetched |
| `exhausted` | `True` only when the server said `hasNextPage === false` |
| `bounded` | `True` when the client's own page budget was reached (the read is **partial**, and says so) |
| `filter` | the filter that was applied, echoed back (so a census can print it) |
| `truncated` | `rows_read != distinct_tasks` — the duplicate-row signal |

`exhausted` and `bounded` are deliberately **separate** flags, because "I read everything the server had" and "I stopped because I ran out of budget" are different claims and must never be conflated.

### 3.3 `list_tasks(...)` — unchanged signature, corrected behaviour

`list_tasks()` keeps returning a `list` (its ~12 call sites do not change) but now **follows the cursor to exhaustion** and returns the de-duplicated population. A caller can no longer receive 20 rows and believe the population is 20. This is the AC1 "complete or explicitly partial" guarantee, satisfied for every existing consumer at once.

### 3.4 The scanner de-duplicates at the boundary

`pending_tech_design_approvals.py` stops hand-rolling its paginator and calls the shared one, so the 573/365 duplication cannot recur. Its census block prints `rows_read`, `distinct_tasks`, `exhausted`/`bounded` and the filter — the same census discipline `1d343dca` requires (AC6 there), so the two surfaces cannot drift.

### 3.5 The queue lane reports its completeness

`agent_task_queue.py` reads through the same primitive and carries the completeness facts into its JSON envelope in one small object, so the mandated lane's reader can see the population it was given.

---

## 4. Acceptance criteria → verification (this matrix lives here, never in a PR body)

| AC | Requirement | Verification | Where |
|---|---|---|---|
| **AC1** | `list_tasks()` is complete or explicitly partial; a caller can never receive 20 rows and believe the population is 20 | Unit test against a committed fixture server that serves 3 pages with `hasNextPage` true/false transitions: assert the returned set equals the full fixture population; assert a short page with `hasNextPage: true` does **not** end the read; assert the bounded case sets `bounded=True` and is loud | `agents/skills/ops/tasks-api/tests/test_task_pagination.py` |
| **AC2** | The read returns its unit and its completeness: rows read, distinct tasks, cursor exhausted, filter applied | Unit test asserts the four facts on a fixture with known duplicates; the scanner census test asserts the census line contains all four; a fixture asserts the **rule**, never a live count | same test file + `test_pending_tech_design_census.py` |
| **AC3** | Every consumer of the filtered read is covered, not just the library: `agent_task_queue.py` **and** `pending_tech_design_approvals.py`; the scanner de-duplicates by id at the paginator boundary | Test: a fixture with a repeated task id across two pages ⇒ scanner output contains that task exactly once; test: the queue's `readCompleteness` is present and its `distinct_tasks` equals the fixture's distinct count; `git grep` sweep shows no remaining hand-rolled `page.nextCursor` consumer in `agents/skills/ops/tasks-api/` outside the shared primitive | `test_task_pagination.py`, `test_pending_tech_design_census.py`, `agents/skills/ops/tasks-api/tests/test_agent_task_queue_completeness.py` |
| **AC4** | Regression guard: a test runs the read against a fixture with **more than 20** gate tasks and asserts the returned set is complete (or explicitly flagged partial). The committed fixture asserts the COMPLETENESS RULE, never the live count | Fixture file `agents/skills/ops/tasks-api/tests/fixtures/gate_tasks_25.json` (25 gate tasks + a deliberate cross-page duplicate). The test asserts completeness, not `== 25` against the live API | `test_task_pagination.py` + fixture |
| **AC5** | Report the measured baseline in a task comment so the next reader can reconcile: Tom's gate queue = 31 tasks (20 visible / 11 hidden), plain open board = 50 tasks (20 visible), oldest hidden gate task `87744315` created 2026-03-06 | The baseline is quoted in this design (§1) and re-posted as a task comment at implementation time, with the post-fix re-measurement (same filters, `limit=20` vs `limit=500`) beside it | task comment on `1d2143a2` |

### 4.1 Additional guard ACs (added by this design, beyond the task's AC1-AC5)

| Guard | Requirement | Verification |
|---|---|---|
| **G1** | No consumer in `agents/` may keep a hand-rolled `page.nextCursor` loop beside the shared primitive | `git grep -n "nextCursor" -- agents/` returns only the shared primitive, the `tasks-analytics` skill (a different endpoint, out of scope) and the `feature-task` Rust crate (different endpoint) |
| **G2** | The fix must not change the server's behaviour or the wire shape | The PR touches **no** `services/` file; `git diff --stat` shows only `agents/` paths; a contract test asserts the client still parses the existing envelope |
| **G3** | The queue's hydration volume must not regress the egress goal (`f597a4a3`) | A before/after HTTP-call count for one queue run is measured and posted; if completeness increases hydration calls beyond the budget, the mitigation in §7.3 is applied |

---

## 5. Implementation plan (milestones, each independently mergeable)

- **M1 — the primitive (agents/skills/ops/tasks-api/tasks_api_client.py).**
  Add `list_tasks_page()`, `list_tasks_complete()` and the `TaskReadResult` shape; re-implement `list_tasks()` on top of them (complete by default, de-duplicated by `id`, with a client-side page budget whose overrun sets `bounded=True` and never truncates silently). Multi-status fan-out keeps its current semantics but de-duplicates across the fan-out (the same task can satisfy two statuses in a moving population).
  *Depends on:* D1, D2.

- **M2 — the consumers (agents/skills/ops/tasks-api/scripts/).**
  `pending_tech_design_approvals.py` drops its hand-rolled paginator for the shared primitive (this is what removes the 573/365 duplication) and its census block prints `rows_read` / `distinct_tasks` / `exhausted` / `bounded` / the filter. `agent_task_queue.py` reads through the shared primitive and emits the completeness object in its envelope.
  *Depends on:* M1; D3.

- **M3 — the guard + docs.**
  The committed fixture, the three test files, and `docs/systems/tasks.md` updated with the read contract (the completeness facts a consumer may rely on, and the rule that a short page is not exhaustion).
  *Depends on:* M1, M2.

No `services/` file is touched in any milestone.

---

## 6. Out of scope

- **The `workflowGateOwner` STAGE MAP** — `services/tasks-api/src/routes/tasks/_deps.ts:33` hard-codes `tech_design -> 'ready'`, so it answers 0 for code tasks whose gate is live at `open`. A `services/` defect; it needs its own held PR and is tracked separately (as Quinn already did for `1d343dca`).
- **The list-route failure that swallows the capacity gate** — `agents/workflows/feature-task/src/spec_check_ready.rs:230-238`.
- **The approver-discovery fix** — task `1d343dca` (approved, Quinn, `2026-12-13T01:52:44Z`).
- **The server-side cursor/source mismatch** (§2.3, F2) — a `services/` change; filed as its own task.
- **The `tasks-analytics` skill's cursor follower** — a different endpoint (`/events`), already correct; not a consumer of `list_tasks()`.

---

## 7. Risks

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R1 | **More rows ⇒ more hydration calls.** The queue hydrates each summary with a per-task detail call (`_task_detail`). A complete read raises the number of tasks hydrated, which pushes against the egress goal of `f597a4a3` ("Reduce Tasks/Neon egress from full-thread polling"). | **High** | Measure before/after HTTP-call count for one queue run and post it (G3). The projection lane (`TASKS_QUEUE_PROJECTION=1`) hydrates through the projection endpoint, which is already the cheap path. If completeness raises the count past the budget, the lane reads the **summary** list complete and hydrates only the tasks the classifier actually surfaces, instead of every row. |
| R2 | Following the cursor on the gate-narrowing path costs more server work per read (the server scans up to 10 batches per page). | Medium | The cursor is only followed when the server says there is more. Unfiltered reads stay single-page unless the population exceeds the page size. |
| R3 | A moving population between page fetches can insert or drop rows (the cursor is `(createdAt, id)` based). | Medium | De-duplication by `id` at the boundary makes the population a set, not a multiset; the census prints `rows_read` **and** `distinct_tasks` so a reader can see the difference. A snapshot-consistent read would need a server cursor/snapshot token — out of scope, filed separately. |
| R4 | The client page budget (the `bounded` case) silently reintroduces truncation. | Medium | `bounded=True` is carried in the returned facts, printed in the census, and asserted in a test. A bounded read is never reported as complete. |
| R5 | The queue envelope grows. | Low | The completeness object is a handful of scalars (~150 B) on a ~45 KB envelope. |
| R6 | The fix lands in `agents/`, but some `agents/` consumers are themselves part of the armed AC1 capture window's measurement. | Low | The capture pins `services/` and four script inputs by content hash; this branch touches `agents/skills/ops/tasks-api/` only. If implementation is found to touch a pinned input, it is held and re-checked before the capture fires (`2026-12-13T13:28:45Z`). |

---

## 8. Open questions and findings

**F1 (finding, not a decision).** The `agent_task_queue.py` lane reads with `limit=200` for the gate-owner and attention-owner buckets. If those populations are under 200 today, the lane is *not* currently truncated — the defect bites at the library level and at any population above the cap. The fix is therefore a **correctness guarantee**, not a "fix today's numbers" change. The baseline in §1 (20 vs 31, 20 vs 50) is the measured shape of the defect at the library's default.

**F2 (finding, filed separately).** The server's response cursor (last **emitted** row) and its internal scan position (last **scanned** row) differ in the gate-narrowing path, which is what makes a follower re-read a band of rows. The client-side de-dup (§3.4) makes the population correct, but the redundant server scan stays until a `services/` PR fixes the cursor to point at the last scanned row. **To be filed as its own task** (it is a `services/` change and must not land inside the AC1 capture window).

**D1 — DECISION: what does "complete" mean for the client?** (blocks M1)
- **(A) Recommended — follow the cursor to exhaustion.** `list_tasks()` returns the whole population; the client stops on `hasNextPage === false` or on its own page budget (whichever comes first, the latter setting `bounded=True`). Cost: extra HTTP calls proportional to the population.
- (B) Keep one page and return the cursor + an explicit `partial` flag; the caller decides whether to follow. Cost: every caller must handle the flag, and today nobody does — so the bug survives in a new shape.

**D2 — DECISION: the return shape.** (blocks M1)
- **(A) Recommended — keep `list_tasks() -> list`** (now complete) and add `list_tasks_complete() -> TaskReadResult` for callers that need the facts. No call site changes; the ~12 existing consumers are fixed at once.
- (B) Change `list_tasks()` to return the result object. Cleaner, but breaks every consumer and every out-of-tree caller at once.

**D3 — DECISION: does the queue envelope carry the completeness facts?** (blocks M2)
- **(A) Recommended — yes**: one small `readCompleteness` object in the queue's JSON envelope, so the mandated lane's reader can see the population it was handed.
- (B) Scanner-only: the census prints the facts on stdout and the envelope stays unchanged.

**D4 — the client page budget's default.** (blocks M1) A safety cap on pages read per call. Recommended: 50 pages (≈ 1 000 tasks at the default page size) — far above any measured population — with `bounded=True` and a loud log when it is reached. Needs a number, not a shape.

---

## 9. Test plan

1. **Unit — pagination.** A fixture HTTP server serving a fixed page sequence: (a) 3 pages, all distinct ⇒ the read returns all of them, `exhausted=True`, `rows_read == distinct_tasks`; (b) a short page with `hasNextPage: true` ⇒ the read **continues**; (c) a page repeating a task id ⇒ `rows_read > distinct_tasks`, `truncated=True`, the returned set has the task once; (d) the page budget reached ⇒ `bounded=True`, `exhausted=False`.
2. **Regression guard (AC4).** The committed 25-gate-task fixture ⇒ the read returns all 25, `exhausted=True`. The fixture asserts the **rule** (complete), never the live count.
3. **Scanner census.** `pending_tech_design_approvals.py` against the fixture ⇒ the census line contains rows read, distinct tasks, exhausted/bounded and the filter; the duplicate task appears once in the candidate list.
4. **Queue completeness.** `agent_task_queue.py` against the fixture ⇒ the envelope carries the completeness object and `distinct_tasks` matches.
5. **No-regression sweep.** `git grep -n "nextCursor" -- agents/` shows no second hand-rolled follower in the tasks-api skill; `git diff --stat` shows no `services/` path (G2).
6. **Live re-measurement (AC5, post-implementation, not in CI).** Re-run the three reads from §1 at `limit=20` and `limit=500` and post both numbers as a task comment, so the before/after is reconcilable by the next reader.

---

## 10. Coordination with `1d343dca`

`1d343dca` (approved by Quinn, `2026-12-13T01:52:44Z`, D1 = A) also touches `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py`: it adds the shared approval-first predicate and makes the census print its filter. This branch changes the same file's **paginator and census**. To avoid two branches editing the same census block:

- This branch owns the **read** half of the census (`rows_read`, `distinct_tasks`, `exhausted`, `bounded`) and the pagination primitive.
- `1d343dca` owns the **membership/filter** half of the census (which tasks are pending, and the filter that was applied).

The shared census block is the one place the two designs meet. Whoever implements second rebases onto the first and merges the two halves of the block rather than picking one. No implementation work is blocked by this: neither branch touches `services/`.

---

## 11. Definition of done

- [ ] D1, D2, D3, D4 answered by Quinn in the task thread.
- [ ] M1, M2, M3 implemented on `task-1d2143a2-work-queue-client-pagination`; **no** `services/` file in the diff.
- [ ] Tests 1-5 green; the 25-task fixture committed.
- [ ] `docs/systems/tasks.md` updated with the read contract.
- [ ] PR opened as **draft**, then converted to ready-for-review once every AC is implemented; `[implementer-prs] <url>` posted as a task comment; the AC evidence lives in the PR body (never in the task description).
- [ ] AC5 baseline + post-fix re-measurement posted as a task comment.
