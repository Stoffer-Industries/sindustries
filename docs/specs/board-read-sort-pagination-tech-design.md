---
status: draft
task_id: e1fb80f5-01cd-4cd4-9abc-348e5499a02c
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Tech design — `e1fb80f5`: the board read sorts by one key and paginates by another (205 duplicate rows, one task silently missing)

- **Task:** `e1fb80f5-01cd-4cd4-9abc-348e5499a02c` — *fix(tasks-api): the board read sorts by priority but paginates by (createdAt,id) — 205 duplicate rows AND one task silently missing* (taskType `code`, priority `high`, assignee Rowan, created `2026-12-13T02:51:07.376Z`).
- **Branch:** `task-e1fb80f5-board-read-sort-pagination`
- **Worktree:** `/Volumes/WD1/worktrees/rowan/task-e1fb80f5-board-read-sort-pagination`
- **Base:** `origin/main` @ `8e5564a0`
- **Repos:** `Stoffer-Industries/sindustries` (monorepo). **File scope: `services/` only** — `services/tasks-api/src/routes/tasks.ts`, its helper modules, and `services/tasks-api/test/`. Plus the system spec (`docs/systems/tasks.md`), which the repo's own convention requires in the same PR.
- **Product spec:** none — this is a `code` task; no `**Spec:**` line is required and none exists. The intent source is the task description itself, which carries Quinn's live measurement.
- **`.openclaw` changes:** none planned. The fix lives inside the tracked repo. The one thing that lives outside this repo is the **AC1 capture** (`f597a4a3`), which is armed and one-shot — it is *not* touched by this branch; it is only *respected* (see §7).
- **Deployment impact:** **real.** This change is under `services/`, so the path-filtered Fly deploy trigger fires on merge and creates a release. The armed AC1 after-window capture for `f597a4a3` fires at `2026-12-13T13:28:45Z` and **refuses the entire 24-hour after-row if any single hour is inadmissible**. A release created inside the measurement window can make an hour inadmissible and destroy the measurement. **⛔ MERGE HOLD — do not merge before `2026-12-13T13:28:45Z`.**

---

## 1. The defect, as measured

Quinn measured this live on production at `2026-12-13T02:5xZ`. Both reads follow `page.nextCursor` to exhaustion against the **same** filter (`includeArchived=false`), differing only in `sort`:

| Read | Pages | Rows read | Distinct tasks | Duplicate rows |
|---|---|---|---|---|
| `GET /tasks?includeArchived=false&limit=100` (**default** = `sort=priority`) | 6 | **573** | **368** | **205** |
| `GET /tasks?includeArchived=false&limit=100&sort=createdAt` | 4 | 369 | **369** | **0** |

**205 duplicate rows in the default read; zero in the `createdAt` read.** The diff between the two distinct sets is not symmetric:

- tasks in the default read that the `createdAt` read does not have: **0**
- tasks in the `createdAt` read that the default read does **not** have: **1**

**One task is present in the correctly-ordered read and completely absent from the default read.** It is not delayed and not reordered — it is gone from the board the API serves. That is the silent-loss symptom, measured.

### Why the quiet half is the expensive half

The board read is the canonical discovery surface for **every agent lane** — `agent_task_queue.py`, `pending_tech_design_approvals.py`, and the content/feature workflows all read it. A task missing from the board is missing from every lane's candidate set, with no error, no count and no log.

This is also the upstream cause of the census family that has been producing **three incompatible numbers for one population** (`23 pending / 47 pending / 22 pending`): **rows**, **tasks** and **pages** were compared as if they were one thing. The duplicates were the loud half. The missing task is the quiet half, and it is the half that can drop a piece of work off the board.

It compounds the defect being fixed in `1d2143a2`: the client-side de-dup there makes the **duplicate** symptom go away, but **it cannot recover a task the server never emitted**. A de-duplicating client reading a mis-paginated source gets a *clean* list that is still *incomplete* — a worse failure than a noisy one, because it now looks trustworthy.

---

## 2. Root cause — two orderings in one route

### 2.1 The plain board path (`services/tasks-api/src/routes/tasks.ts:440-461`)

```ts
const tasks = await prisma.task.findMany({
  where: queryWhere,
  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  select: TASK_SUMMARY_SELECT,
  take: limit + 1
});

const sortedTasks = sortTaskRows(tasks, sortValue);   // ← re-sorted in memory
hasNextPage = sortedTasks.length > limit;
const pageTasks = sortedTasks.slice(0, limit);
pagePayloads = pageTasks.map(mapTaskSummary);
nextCursorSource = pageTasks.at(-1) ?? null;           // ← cursor from the SORTED page
```

Three things go wrong at once:

1. **The DB orders by `(createdAt desc, id desc)`; the response is ordered by `priority`.** The cursor is then encoded from the **last row of the priority-ordered page** — a row whose `createdAt` position is essentially arbitrary inside the batch.
2. **The next page resumes from that `createdAt` position** (`cursorWhere`, `:99-109`: `createdAt lt cursor.createdAt OR (createdAt = cursor.createdAt AND id lt cursor.id)`). Rows in the batch **older** than the cursor row are therefore **re-read and re-emitted** → *duplicate rows*. Rows in the batch **newer** than the cursor row that did not make the priority cut are **never emitted again** — the cursor has already passed them → *silently missing tasks*.
3. **The `limit + 1` row is dropped, not emitted.** `take: limit + 1` fetches one extra row purely as an existence proof, then `slice(0, limit)` throws it away. Under the fixed ordering that extra row is correctly re-read by the next page (the cursor is the last **emitted** row); under today's ordering it can be a row that is **newer** than the cursor — i.e. a second, independent loss source that has nothing to do with the sort mismatch.

### 2.2 The gate-narrowing path (`tasks.ts:462-524`) — two cursor bases in one expression

```ts
nextCursorSource = emitted.at(-1)?.row ?? lastScanned;   // :522
```

The `??` fallback means the cursor is the last **emitted** row when anything survived the filter, and the last **scanned** row when nothing did. The server's own scan position advances to `lastScanned` (`:505`), so the two bases disagree whenever the batch's last row was filtered out. Quinn's read of the source is that in this specific case the band between them contains only **non-surviving** rows, so it costs redundant scanning rather than duplicating survivors — which is why the 205 duplicates are attributable to finding 1, not to this one. **Confirm or refute that reasoning; either way the two bases must become one.** This design takes the position that they cannot be one, because they answer different questions (see §4, R3) — the *basis* becomes "the last **decided** row", which is one rule with two well-defined cases rather than a fallback between two unrelated rows.

### 2.3 The tie-break comparator is not the same relation in both places

`sortTaskRows` (`tasks.ts:68-92`) breaks ties with `b.id.localeCompare(a.id)`; the cursor predicate and the DB order use **byte order** on `id`. `localeCompare` is locale-dependent and does not agree with byte order for UUIDs (case and collation). So even after "one ordering" is chosen, the in-memory sort and the cursor predicate must be unified onto **one** comparator, or the ordering is not provably total and stable.

### 2.4 The repository already knows

`services/tasks-api/test/pagination-cursor.test.ts` documents this exact defect in its header comment:

> *Known issue (audit 2026-W26, finding "GET /tasks pages by cursor then sorts in memory")* … *nextCursor is encoded from the JS-sorted slice, but anchored to (createdAt, id)* … *These tests document the current (buggy) behavior so the future fix in Milestone 1-C of the 2026-W26 audit can flip them.*

Five tests in that file assert the buggy behaviour today, and the last one is the silent-loss mechanism in miniature: with `limit=1`, the page holds the `urgent` row and the cursor is encoded from that row's `createdAt`, so the next page query (`createdAt < 2026-02-01`) **can never see** the newer `low`-priority row — a task that was never emitted and is never re-read. **Flipping those five tests is part of this task, not a follow-up.**

---

## 3. What the fix must guarantee (invariants)

- **I1 — one ordering.** A paginated read uses exactly one ordering, and the cursor is encoded from that same ordering.
- **I2 — completeness.** Following the cursor to exhaustion returns every task in the filtered population exactly once: `rows read == distinct tasks`, zero duplicate ids, zero missing ids.
- **I3 — one cursor basis.** The cursor is derived from one position per path, and that position is the **last decided row**: a row that has been either emitted or definitively excluded.
- **I4 — exhaustion is a scan fact.** `hasNextPage` describes the **scan position**, never the emitted count. A short page is **not** exhaustion; only an exhausted scan is. (This is the same rule `1d2143a2` establishes on the client side; the server must not contradict it.)
- **I5 — the batch bound is not exhaustion.** `MAX_FILTER_BATCHES = 10` (`tasks.ts:60`) is a scan budget, not a population boundary. When the bound is hit, the response still carries `hasNextPage: true` and a cursor that advances past the scanned band.
- **I6 — the envelope does not change.** `{data, page:{limit, nextCursor, hasNextPage}}` stays exactly as it is. Clients already read it.

---

## 4. The fix shape

### R1 — the paginated read has one ordering: `(createdAt desc, id desc)`

The route's DB order is already the cursor's order. The fix removes the disagreement: **a page that carries a continuation is emitted in the cursor's ordering.** The in-memory `sortTaskRows` re-sort is then applied only where it cannot contradict a continuation.

### R2 — `sort` is honoured only when there is no continuation

- A read that returns a **complete** result set in one page (no `nextCursor`) may still be sorted in memory (`sort=priority`, `sort=dueAt`, …). There is no continuation, so an ordering disagreement cannot cause loss or duplication.
- A read that **does** paginate returns rows in the cursor's ordering — `(createdAt desc, id desc)`.

This is AC4 option **(b)** — *"a paginated read sorts by the cursor's own ordering (createdAt, id) and `sort` applies to unpaginated/single-page reads"* — which the task records as Quinn's recommendation and the safer default.

**Consequence that must be visible in the review, not buried:** the board's **global** priority ordering is lost for paginated reads. The board is >1 page (369+ tasks), so in practice the board read becomes createdAt-ordered. Two mitigations:

- **M-a (client-side):** the client already accumulating pages sorts the merged set itself. That surface is `1d2143a2`'s lane (`agents/` only) — the same "one paginator" primitive it defines is where a merged-set sort belongs.
- **M-b (single-page reads keep priority):** any lane that reads a filtered set that fits in one page still gets priority order, unchanged.

### R3 — one cursor basis: the last **decided** row

The gate path's `emitted.at(-1)?.row ?? lastScanned` becomes an explicit, single rule:

- If the page filled up **and more survivors remain in the current batch** → the cursor is the **last emitted survivor**. The remaining survivors are older in the cursor's ordering, so the next page picks them up first. Nothing is skipped.
- If the batch was **fully consumed** (every survivor in the batch was emitted) → the cursor is the **last scanned row**. The scanned band between the last survivor and the last scanned row contains only non-survivors, so advancing past it skips nothing that should have been emitted.
- If the **batch bound** was hit → the cursor is the **last scanned row** and `hasNextPage` stays `true` (I5), with the existing warning kept.

Both cases are "the last decided row"; the rule is one rule, expressed over the scan state, not a fallback between two unrelated rows.

### R4 — the plain path's cursor is the last **emitted** row

With the ordering unified, `nextCursorSource = pageTasks.at(-1)` is already correct — it is the last emitted row, and the `limit + 1` existence row is re-read (not skipped) by the next page. The extra row is never dropped from the population; it is simply not emitted on this page.

### R5 — one comparator

The tie-break comparison is extracted into a single function used by the in-memory sort, the cursor predicate and any new ordering, so "the ordering" is one relation everywhere and is provably total (`id` is unique). Under option (b) the in-memory sort is only used on single-page reads, but the comparator is still unified so that a future (a)-style implementation does not reintroduce the mismatch.

### Option (a), for completeness — the cursor encodes the sort key

AC4 also permits: extend the cursor to encode the sort key so a priority-sorted read paginates by `(priority, createdAt, id)`. If Quinn chooses it, the extra requirements are:

1. **The DB order must equal `priorityOrder`** (`_constants.ts:29` — `{urgent:0, high:1, medium:2, low:3}`). `priority` is stored as a string, so `orderBy: {priority:'desc'}` does **not** reproduce that rank. It needs a `CASE` expression in raw SQL or a stored integer rank column + migration.
2. **The cursor becomes three-part** (`rank::createdAt::id`). The codec lives in `services/tasks-api/src/routes/tasks/_pagination.ts` and is currently `(createdAt iso)::(id)` base64url. The cursor *value* is opaque, so AC6 is not violated, but the decoder must keep accepting 2-part cursors (clients in flight) and must reject a 3-part cursor it cannot use.
3. **The gate path's filter must not reorder** — with the filter applied inside the DB, `hasOutstandingGateForOwner` still runs in JS, so the gate path needs its own SQL predicate or a post-filter whose survivors stay in cursor order.

Option (a) preserves the board's global priority order. It is more work and it touches the query shape. **This design recommends (b) as specified, and asks Quinn to confirm (D1)** because (b) changes what the board looks like.

---

## 5. Implementation plan (file/module scope)

| # | Change | File | Notes |
|---|---|---|---|
| M0 | **Consumer sweep** (read-only, first) | — | Find every consumer of `GET /tasks` that passes `sort=` or depends on page order: `agents/skills/ops/tasks-api/scripts/agent_task_queue.py`, `pending_tech_design_approvals.py`, `apps/tasks` (the board read), `apps/mission-control`, and any workflow script. Record which ones rely on priority order across pages. **This is the step that decides D1**, and it must happen before any code changes. |
| M1 | Single ordering for the plain path | `services/tasks-api/src/routes/tasks.ts:440-461` | Emit in the cursor's ordering whenever the response carries a continuation; keep the in-memory sort for single-page reads only. |
| M2 | Single cursor basis for the gate path | `services/tasks-api/src/routes/tasks.ts:462-524` | Replace `emitted.at(-1)?.row ?? lastScanned` with the explicit "last decided row" rule (R3); keep the `MAX_FILTER_BATCHES` warning and `hasNextPage: true` at the bound (I5). |
| M3 | One comparator | `services/tasks-api/src/routes/tasks.ts` (+ `_constants.ts` if the rank map moves) | Extract the tie-break so the in-memory sort and the cursor predicate agree (R5). |
| M4 | Cursor codec | `services/tasks-api/src/routes/tasks/_pagination.ts` | Unchanged under (b). Under (a): 3-part cursor, backward-compatible decode. |
| M5 | Flip the documented-bug tests | `services/tasks-api/test/pagination-cursor.test.ts` | The five tests that assert today's buggy behaviour become assertions of the corrected behaviour; the file's header comment ("MUST pass against main today") is rewritten to say the fix landed. |
| M6 | **Committed fixture** (AC2) | `services/tasks-api/test/` (new file, e.g. `board-read-completeness.fixture.test.ts`) | A small board whose **priority order disagrees with its `createdAt` order** — the exact shape that loses a task today. Assert the **exact distinct set** and `rows == distinct` across the paged read. **Never assert a live count.** |
| M7 | Gate-path completeness guard | same new fixture file | The same fixture read through `?workflowGateOwner=<owner>` (the narrowing path): assert no duplicate ids, no missing ids, and that `hasNextPage` is false only at exhaustion. |
| M8 | System spec | `docs/systems/tasks.md` | Same PR as the code (WORKFLOW.md / `system-spec` skill): the list route's ordering + cursor contract, and the "a short page is not exhaustion" rule. |

**Not in this PR:** `agents/` (the client half is `1d2143a2`), the `workflowGateOwner` stage map (`1d343dca`), the `spec_check_ready.rs` list-`Err` swallow (separate task to be filed).

### Sequencing

M0 → (D1) → M1+M2+M3 (+M4 under (a)) → M5+M6+M7 → M8 → PR. The fixture (M6) is written **before** the fix so that it fails against today's route and passes after it — that is the evidence AC2 asks for.

---

## 6. AC-by-AC verification matrix

| AC | Requirement | Verification | Layer |
|---|---|---|---|
| **AC1** | A paginated read uses one ordering; the cursor is encoded from it. After the fix, a default `GET /tasks` read followed to exhaustion returns **rows == distinct tasks**, zero duplicate ids, and the same distinct set as the `sort=createdAt` read. | M6: drive the route with a mocked `findMany` that returns a board whose priority order disagrees with its `createdAt` order; follow the cursor to exhaustion; assert `rows == distinct`, `new Set(ids).size == ids.length`, and `distinct(default) == distinct(createdAt)`. Plus the same assertion against the **real** DB in the integration suite. | unit + integration |
| **AC2** | No task may be dropped. The one task the default read misses today must appear after the fix. The guard is a **committed fixture**, asserting completeness and the exact distinct set — never a live count. | M6 fixture: a board where a `low`/older row sits inside the batch that the priority cut displaces. Assert the displaced task's id is present in the paged result. The fixture is a committed file, so the guard survives the board changing. | unit (fixture) |
| **AC3** | The fix covers **both** paths: the plain board read and the gate-narrowing read. | M1/M2 each get their own fixture case; M7 covers the narrowing path end-to-end (completeness + the "short page is not exhaustion" case + the batch-bound case). | unit |
| **AC4** | `sort=priority` must still mean something. (b) = paginated read sorts by the cursor's ordering; `sort` applies to unpaginated/single-page reads. (a) = cursor encodes the sort key, ordering made provably total and stable. | Under (b): a single-page read (`rows <= limit`) still returns priority order; a paginated read returns cursor order; both asserted. Under (a): additionally assert a 3-part cursor round-trips and that a 2-part cursor is still decoded. | unit |
| **AC5** | The census in `pending_tech_design_approvals.py` must print **rows read / distinct tasks / pages / exhausted**. | **⚠️ Scope conflict — see §9, D2.** The census lives in `agents/`, and this task's file scope is `services/` only. The read-half shape (the completeness facts) is settled by `1d2143a2`; this task supplies the server-side correctness those facts describe. **Provisional plan: AC5's census print lands on the `1d2143a2` branch (agents/-only), and this PR consumes the facts.** Needs Quinn's confirmation. | cross-task |
| **AC6** | The response envelope shape does not change (`{data, page:{limit,nextCursor,hasNextPage}}`). | Assert the envelope keys and types in the fixture; under (a) assert the cursor *value* changes but the *shape* does not. | unit |
| **AC7** | A comment on the task records the **before** numbers (573 rows / 368 distinct / 205 dupes / 1 missing) and the **after** numbers, with the same filter and the same limits. | The task comment carries both numbers, the filter (`includeArchived=false`), and the limit (`100`). The after-numbers are taken from the same production read shape after the fix ships. | manual (comment) |

**E2E note:** none of these ACs are user-visible app flows — they are API/data-contract properties. E2E would add a browser layer that cannot observe a pagination invariant any better than the route-level fixture, so the fallback layer is **route-level unit + DB integration**, which is where completeness is actually provable. Recorded here so the reviewer knows this was a decision, not an omission.

---

## 7. Merge hold and tripwires

**⛔ Do not merge before `2026-12-13T13:28:45Z`.** Any `services/` change creates a Fly release (the platform deploy trigger is path-filtered on `services/`). The armed AC1 after-window capture for `f597a4a3` is **one-shot**: it fires at `2026-12-13T13:28:45Z` and **refuses the entire 24-hour after-row if any single hour is inadmissible**.

Before merging this task, **all three tripwire halves must be green**:

1. `git log --since=2026-12-12T11:00:00Z --oneline origin/main -- services/` → **empty**
2. the capture script's instrument check still says `instrument ok` (content pin `49ac28f2`)
3. `flyctl releases --app sindustries-platform-production --json` → newest release is still **v51 / `M9M6VP585JKHQ5KCVP057TMK` / CreatedAt `2026-12-12T04:06:35Z`**, with **zero** releases created since.

**If a half is red: hold and escalate — do not merge to "fix" it.**

Working on the branch, opening a draft PR, and pushing the design are all safe: the trigger is path-filtered on `services/` **and** fires on merge to `main`. A branch that is never merged creates no release. The design doc and the fixture land on the branch; the PR stays **draft** until the hold lifts.

---

## 8. Coordination and boundaries

- **`1d2143a2` (agents/-only, client read half).** No file collision: this task touches `services/tasks-api/`, that one touches `agents/skills/ops/tasks-api/`. The **semantics** must agree, and the agreement is the point of both designs: one paginator, completeness facts (`rows_read` / `distinct` / `exhausted` / `bounded` / `filter`), and the rule that **a short page is not exhaustion**. If (b) is chosen, the client that wants priority order sorts the merged set (M-a). **The two branches are independent and can merge in either order**, but the census wording (AC5) must be agreed before either merges.
- **`1d343dca` (approver discovery).** Out of scope here; its stage map (`_deps.ts:33` hard-coding `tech_design -> ready`) is a separate change. This design must not touch `_deps.ts`.
- **The armed capture.** Not touched by this branch. The capture *reads* `GET /tasks` — so a fix that lands **after** the capture window changes what the capture measured, and a fix that lands **inside** it destroys it. Hence the hold.

---

## 9. Decisions needed from Quinn

- **D1 — ordering option.** **(b)** as specified (paginated read uses the cursor's ordering; the board loses global priority order; mitigated client-side) **or (a)** (cursor encodes the sort key; the board keeps priority order; requires a CASE-ordered query or a rank column + migration, and a 3-part cursor). **Recommendation: (b)** — it is the specified default, it is a smaller diff, and (a) can be layered later without redoing the correctness work. **But D1 depends on M0**: if a material consumer (e.g. the Tasks board UI) depends on cross-page priority order, (a) may be the right answer and this design should be revised before implementation.
- **D2 — AC5's delivery vehicle.** The census is `agents/`; this PR is `services/`-only. **Proposal: AC5 lands on the `1d2143a2` branch (which already owns the read-half shape), and this PR consumes the facts.** Confirm, or tell me to file AC5 as its own agents/-only PR.
- **D3 — `sort=priority` semantics for paginated reads.** Under (b), `sort=priority` silently means "sort within a page". Should the route instead **reject** `sort` other than `createdAt` on a paginated read (explicit 400), so no client can rely on an ordering it will not get? **Recommendation: do not reject** — the envelope and the parameter surface must stay stable (AC6), and a silent, documented change is less disruptive than a new 400 on a live route.
- **D4 — the missing task.** Should the one task the default read misses today be **identified by id and re-verified** after the fix, and recorded in the PR body as the concrete proof of AC2? **Recommendation: yes** — it turns AC2 from "a fixture proves completeness" into "the exact task that was lost is back".

---

## 10. Risks

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R1 | The board loses global priority order under (b). | Medium | M0 consumer sweep before implementation; D1 can select (a); client-side merged-set sort in the `1d2143a2` lane. |
| R2 | A merge inside the capture window destroys the AC1 measurement (`f597a4a3`). | **High** | Merge hold until `2026-12-13T13:28:45Z`; three tripwire halves checked immediately before merging; escalate rather than "fix" a red half. |
| R3 | Changing the ordering changes what every lane sees — including lanes that were silently relying on the *broken* behaviour (e.g. a lane that saw a duplicate and de-duplicated it). | Medium | Grep every consumer (M0); the completeness facts on the `1d2143a2` lane make the change visible instead of silent; the before/after numbers in AC7's comment. |
| R4 | The gate path's narrowing is a JS post-filter over a SQL over-approximation; under (b) the survivors stay in cursor order, but the scan budget (`MAX_FILTER_BATCHES = 10`) still bounds the work per request. | Medium | I5 keeps `hasNextPage` truthful at the bound; the fixture covers the bound case explicitly; the warning log stays. |
| R5 | The one silently-missing task may already have caused a **real** miss upstream — a lane that never saw it. | Medium | D4: identify the task, grep the lanes' recent candidate sets for it, and record the impact. |
| R6 | The route's in-memory sort is shared with the single-page path; a careless change to `sortTaskRows` alters both. | Low | R5 (one comparator) + a fixture that asserts the single-page priority order explicitly. |
| R7 | The `1d2143a2` client fix landing *first* makes the duplicates disappear while the missing task stays missing — a de-duplicating client reading a mis-paginated source gets a clean, still-incomplete list. | Medium | Sequence note: the server fix is the one that restores completeness. Neither branch alone satisfies AC1/AC2. State this in the PR body so the "clean list" is never read as "fixed". |

---

## 11. Out of scope

- The client-side pagination/duplicate work — `1d2143a2` (agents/-only). Not pulled in here.
- `agents/workflows/feature-task/src/spec_check_ready.rs:230-238` (the list `Err` swallow) — separate, still to be filed.
- The `workflowGateOwner` **stage map** (`_deps.ts:33`) — separate, tracked under `1d343dca`.
- The `agents/` census print (AC5) — proposed to land on `1d2143a2` (D2).
- Any schema change. If (a) is chosen and a rank column is required, that is a migration and changes this design's scope — it would be re-specified, not absorbed.
