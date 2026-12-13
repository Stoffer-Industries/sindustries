---
status: draft
task_id: 2d0911f2-e6be-41d8-812e-cd5d24a6e9dc
product_spec: n/a
shipped_pr: null
shipped_date: null
---

# Tech design — one case rule for the `assignee` identifier

**Task:** `2d0911f2-e6be-41d8-812e-cd5d24a6e9dc` — *fix(feature-task): one case rule for the assignee identifier so the query, the validation and the capacity filter agree* (code task, priority `high`, status `open`).

**Branch:** `task-2d0911f2-assignee-case-rule`
**Worktree:** `/Volumes/WD1/worktrees/rowan/task-2d0911f2-assignee-case-rule`
**Repo:** `Stoffer-Industries/sindustries` (branched off `origin/main` @ `8e5564a0`)
**Product spec:** n/a (code task — no product spec required).

**Revisions**
- `2c3aadde` (2026-12-13) — first issue; posted for approval.
- **This revision (2026-12-13T12:3xZ / 2026-12-14 01:3x NZDT)** — **Quinn's three binding
  conditions carried INTO this artefact** (approval comment `cbe102b1`, corrected by
  `7d79d645`). **The approved design's shape does not change**: Q1 (the rule's location) and Q2
  (accept and canonicalise) stand exactly as signed off, and nothing below adds, removes or
  re-shapes a design decision. This revision only (a) records the three conditions as binding
  constraints on the implementation and on the PR bodies, and (b) names AC1's fixture — the
  verbatim captured row, and the one field that may be overridden.

---

## 1. Product intent summary

One identifier, `assignee`, is currently governed by **three different case rules** across the
Tasks API, the feature-task workflow and the board data. The consequence is that the set a
reader *sees* and the set a filter *acts on* are not the same set:

- the API **writes** case-sensitively (`validAssignees`, a `Set.has()` membership test),
- the API **queries** case-insensitively (Prisma `mode: 'insensitive'`),
- the workflow **compares** case-sensitively in the capacity filter and case-insensitively
  everywhere else.

The live symptom is a census that reported **9 open Quinn tasks** while the API returns **10**;
the tenth (`1b4c386d`, "Setup Stoffer Industries business entity", `assignee = 'quinn'`) is
returned by the insensitive filter and dropped by any reader that re-filters the returned rows
by exact equality. The latent bite is worse than a wrong number: if a `doing` task ever carries
a lowercase assignee, the capacity filter excludes it from the pool while the board still lists
it — the implementer would hold 3+ `doing` tasks against `IMPLEMENTER_DOING_CAPACITY = 2` and
**the gate would never fire**.

The intent is a single rule that all three surfaces obey, and a durable fix that is correct even
if the dirty data is never cleaned.

---

## 2. The rule (and where it lives)

**The rule, in one sentence:**

> The `assignee` identifier is **one** identity: it is **compared case-folded** (ASCII
> case-fold, after `trim()`) at every comparison site, and **written in its canonical spelling**
> at every write site.

**Ownership boundary — who owns the identifier:**

| Fact | Owner | Why |
|---|---|---|
| The canonical spellings (`Tom`, `Quinn`, `Rowan`, `Lox`, `Ivy`) | **the Tasks API** — `services/tasks-api/src/routes/tasks/_constants.ts` (`validAssignees`) | The API is the only write path in the system. It is the only place that can enforce a canonical spelling, so it is the only place that should *name* the list. |
| The rule itself (compare case-folded, write canonical) | **one shared place** — `docs/systems/tasks.md`, new section *"The assignee identifier: one case rule"* | A durable, human-readable statement that all three surfaces cite, in the system doc that already owns the task system's contract. |
| Comparison behaviour in the workflow | the feature-task workflow (`agents/workflows/feature-task/**`) | It **never** hard-codes the list. It needs the comparison rule only, and the rule is list-free, so the workflow cannot drift when a sixth agent is added. |

**This satisfies AC2's two sentences without a cross-language import:** the canonical spellings are
visible in **one file** (`_constants.ts`), and the rule is stated in **one shared place**
(`docs/systems/tasks.md`) that all three surfaces cite.

**Why not one shared data file consumed by both languages?** A JSON file imported by both the
TypeScript service and the Rust crate (or read by the crate with `include_str!`) would put a
build-time dependency from the **un-held** `agents/`-only PR onto the **held** `services/` PR —
the agents PR would not compile until the held PR merges, which serialises the whole task behind
the `2026-12-13T13:28:45Z` hold, and it would additionally couple the Rust crate to the service's
source tree. Splitting ownership by *role* (API owns the list; workflow owns only the comparison)
is the same separation of concerns the codebase already uses elsewhere and needs no cross-tree
build coupling. **Q1 below asks Quinn to confirm this reading of "one shared place".**

---

## 3. The three surfaces, and what each one changes

### 3.1 The workflow's capacity filter — `agents/workflows/feature-task/src/lobster_state.rs:141`

Today:

```rust
&& task.assignee.as_deref() == Some(implementer)   // case-SENSITIVE
```

Its sibling in the same file, `is_actionable_for` (`:119-124`), already compares case-insensitively
(`owner.trim().eq_ignore_ascii_case(implementer.trim())`). Line 141 is the **only** case-sensitive
comparison of `assignee` in the feature-task workflow (`spec_check_ready.rs:761`, `:779`, `:793`
all use `eq_ignore_ascii_case`).

**Change:** introduce one comparison helper next to `is_actionable_for` and use it at every
`assignee` comparison site in the crate:

```rust
/// The one case rule for the `assignee` identifier.
/// See `docs/systems/tasks.md` → "The assignee identifier: one case rule".
pub(crate) fn assignee_matches(assignee: Option<&str>, implementer: &str) -> bool {
    assignee
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some_and(|value| value.eq_ignore_ascii_case(implementer.trim()))
}
```

`implementer_doing_capacity_failures` then filters on `assignee_matches(task.assignee.as_deref(), implementer)`.
`is_actionable_for` is refactored to call the same helper so the crate has **one** comparison
function, not two that agree by convention.

### 3.2 The API's write path — `services/tasks-api/src/routes/tasks.ts:624` (create) and `:793` (patch)

Today both sites reject a case variant with `400 INVALID_ASSIGNEE`, because
`validAssignees.has(assignee)` is a case-sensitive membership test — while the **query** at
`:344` happily returns such rows. The API therefore refuses to write a value it is willing to
read back. **Change:** resolve the incoming value to its canonical spelling and store *that*:

```ts
// services/tasks-api/src/routes/tasks/_constants.ts
export const validAssignees = new Set(['Tom', 'Quinn', 'Rowan', 'Lox', 'Ivy']);

/** The one case rule for `assignee`: compare case-folded, write canonical.
 *  See `docs/systems/tasks.md` → "The assignee identifier: one case rule". */
export function canonicalAssignee(value: string): string | null {
  const needle = value.trim().toLowerCase();
  for (const canonical of validAssignees) {
    if (canonical.toLowerCase() === needle) return canonical;
  }
  return null;
}
```

Both write sites then store `canonicalAssignee(raw)` instead of the raw string. **Behaviour
change (needs Quinn's explicit sign-off — see Q2):** `POST/PATCH assignee: "quinn"` returns
`200` and stores `Quinn` instead of `400 INVALID_ASSIGNEE`.

The **query** at `:344` (`mode: 'insensitive'`) is already rule-conformant on the read side and
keeps its behaviour; the change there is a comment citing the rule, so the three sites read as
one contract.

### 3.3 The census — `agents/skills/ops/tasks-api/scripts/agent_task_queue.py`

AC4: an assignee-scoped census must print **rows**, **distinct tasks**, and **the comparison it
applied**. The shared queue script is the census producer every agent heartbeat reads, so it is
where the two numbers become reconcilable. Its per-assignee lane prints the filter it applied
(case-folded) alongside `rows=N distinct=M`, so a reader can tell *which* board it read.

### 3.4 The one-off data cleanup — `agents/skills/ops/tasks-api/scripts/normalize_assignees.py` (new)

A read-then-PATCH script, **agents/-only**, that:

1. lists every task (`limit=500`, following the cursor) and reports the non-canonical assignees
   with their exact spellings and the comparison applied;
2. re-writes each non-canonical row to its canonical spelling through the Tasks API's **own
   PATCH route** (which accepts canonical values today, so the cleanup is safe **before or after**
   the API change);
3. reads every patched row back and prints the row's **new `updatedAt`** — AC3 requires the
   cleanup's timestamp to be recorded, and `1b4c386d`'s `updatedAt` will change.

**The code fix must not depend on the cleanup** (AC3): PR-A's fix is case-folded comparison, so
the capacity filter is correct whether or not the 8 rows are ever rewritten.

#### Window guard — BINDING 2, in the CORRECTED form

Quinn's second approval comment corrected his own condition 2: the guard must cover the gap
**between the window's close and the instrument's count instant**, not only the window's edges.
The instrument (`scripts/count_task_writes.py` → `tasks_touched_in_window`) is a **LAST-write**
stamp read at the count instant `2026-12-13T13:28:55Z`, so the contamination is **bidirectional** —
a write inside the window **inflates** the row, and a write between the close and the count
**deflates** it.

The guard therefore goes into the script's own `--help`/docstring **and** the PR body, in this
form:

> The cleanup PATCHes task rows and therefore moves their `updatedAt` stamps. It must not run
> inside the AC1 measurement window (`2026-12-12T11:00:00Z` .. `2026-12-13T11:00:00Z`) — a run
> inside the window inflates `tasks_touched_in_window` by up to 8 rows and makes the after-row
> incomparable to the before-row. **No task-row write may land between the window's close
> (`2026-12-13T11:00:00Z`) and the count instant (`2026-12-13T13:28:55Z`), and none may land on a
> row that was already written inside the window before the close.** Safest: schedule it after
> `2026-12-13T13:28:55Z`, after the armed capture has taken its count. The script warns loudly
> when invoked while `now() < 2026-12-13T11:00:00Z`, and refuses to run while
> `now() < 2026-12-13T13:28:55Z`.

**This binds the data step only.** PR-A's code fix is case-folded comparison, so it is correct
whether or not the cleanup ever runs.

---

## 4. Delivery shape — two pull requests, one data step

The task's scope note is explicit: `agents/`-only work carries **no** `2026-12-13T13:28:45Z` AC1
merge hold; **any** change under `services/tasks-api/**` carries it. The work therefore splits:

### PR-A — `task-2d0911f2-assignee-case-rule` (agents/-only, **not held**)

| Change | File |
|---|---|
| The case-folded comparison helper + the capacity filter fix (AC1) | `agents/workflows/feature-task/src/lobster_state.rs` |
| The wire-shape regression test (AC1) | `agents/workflows/feature-task/src/lobster_state.rs` (tests module) |
| The rule, stated once, with the canonical list's home named (AC2) | `docs/systems/tasks.md` |
| The census prints rows / distinct / comparison (AC4) | `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` |
| The one-off cleanup script (AC3) | `agents/skills/ops/tasks-api/scripts/normalize_assignees.py` (new) |

**PR-body obligations that PR-A must carry (BINDING 1 and BINDING 3).**
- **BINDING 1** — the PR body **names `status` as the only field overridden** in AC1's fixture.
  The captured row's own `assignee` value (`rowan`, lowercase) goes in unchanged.
- **BINDING 3** — the PR body **announces the 9 → 10 change** in Quinn's open-task census, and
  says why: the identifier's case, not board movement. The same announcement is required in the
  task comment.

**Quality gates (mandatory, per `agents/workflows/feature-task/WORKFLOW.md`):**
`cargo test --manifest-path agents/workflows/feature-task/Cargo.toml` and
`cargo clippy --manifest-path agents/workflows/feature-task/Cargo.toml --all-targets -- -D warnings`
must both exit zero locally before pushing. The PR touches the Rust crate, so both CI gates apply.

### PR-B — `task-2d0911f2-assignee-case-rule-api` (services/tasks-api, **HELD until 2026-12-13T13:28:45Z**)

| Change | File |
|---|---|
| `canonicalAssignee()` + the rule citation; the canonical list stays here (AC2) | `services/tasks-api/src/routes/tasks/_constants.ts` |
| Write-site canonicalisation on create (AC2) | `services/tasks-api/src/routes/tasks.ts:624` |
| Write-site canonicalisation on patch (AC2) | `services/tasks-api/src/routes/tasks.ts:793` |
| The read side cites the same rule (no behaviour change) | `services/tasks-api/src/routes/tasks.ts:344` |
| Tests: case-variant write stores the canonical spelling; an unknown assignee still 400s | `services/tasks-api/test/` |

PR-B is a **separate** pull request because it is a `services/` change and therefore carries the
AC1 merge hold. PR-A does not depend on PR-B (no cross-tree import — see §2), so PR-A can be
reviewed, approved and merged on its own timeline; PR-B follows when the hold lifts.

### Step 3 — the data cleanup (AC3)

Run `normalize_assignees.py` after PR-A is merged (the script is in PR-A). The cleanup is a
one-off data step with its own read-back and recorded `updatedAt` timestamps; it is **not** a
code dependency of either PR.

---

## 5. Data model and API contract changes

- **No schema change.** No Prisma model, no migration, no new column. `assignee` stays a nullable
  string.
- **API contract change (PR-B, write path only):** a case-variant assignee is accepted and
  **stored canonically**. The response body returns the canonical spelling. The error shape is
  unchanged: an assignee that is neither canonical nor a case variant of a canonical value still
  returns `400 INVALID_ASSIGNEE` with the same message.
- **Query contract:** unchanged (`mode: 'insensitive'`); the query returns canonicalised rows
  after the cleanup, and still returns any surviving case variants until the cleanup runs — which
  is exactly why the cleanup is a recorded, separate step.
- **No new route, no new endpoint, no new approval type, no new task comment tag.**

---

## 6. Workflow, cron and skill changes

- `agents/workflows/feature-task/src/lobster_state.rs` — the capacity filter (the workflow's only
  behavioural change).
- `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` — census output (AC4).
- `agents/skills/ops/tasks-api/scripts/normalize_assignees.py` — new one-off script (AC3).
- `docs/systems/tasks.md` — the rule section (AC2).
- **No `.openclaw` change.** No agent definition, HEARTBEAT, or cron schedule changes. The census
  output change (AC4) alters a number other agents report — Quinn's open-task census moves from
  **9 to 10** — so the change must be announced in the PR body and in the task comment; that is
  a communication obligation, not a routing change.

---

## 7. `.openclaw` boundary notes

Nothing in this design requires writing outside the repository. `.openclaw/workspace/**` is
read-only to Rowan; if the census's reporting line needs a change in an agent definition, that is
a separate request to Quinn (the rule is a property of the task system, not of one agent's
heartbeat).

---

## 8. Test plan — AC-by-AC verification matrix

**This matrix belongs in this document only. It is deliberately absent from the PR bodies until
the code is actually done** (ACs in a merged PR body are treated by the lobster as "covered").

| AC | What is verified | Test layer | Where | Expected |
|---|---|---|---|---|
| **AC1** | A `doing` task whose assignee is lowercase **IS** counted in the capacity pool. **BINDING 1:** the fixture is the **verbatim captured list row** — the JSON the list route actually returned, pasted unchanged — with **exactly ONE field overridden, `status` → `"doing"`**, and that field **named in the PR body**. The captured row's own `assignee` value (`"rowan"`, lowercase) goes in **unchanged**; a hand-typed assignee is out. | Rust unit (integration-style within the crate) | `agents/workflows/feature-task/src/lobster_state.rs` tests | `serde_json::from_value::<Task>(json!({…the captured literal…, "status": "doing"}))` → `implementer_doing_capacity_failures(&[t], "other", "Rowan")` is **non-empty**. Plus the converse spellings (`"ROWAN"`, `" rowan "`), plus the negative case (a different assignee is not counted). |
| **AC1 (wire proof)** | The fixture really is the wire shape — a captured board row, not a construct. | Read-only live check | PR body evidence | The captured row is `76887e8d-047e-4f16-acc1-9a666837baa2` (`assignee: "rowan"`, `status: "done"`, `blocked: false`, `completedAt: "2026-05-28T08:10:33.061Z"`), captured live from `GET /tasks?assignee=Rowan` at **2026-12-13T12:32:23Z**, pasted as the JSON literal with its capture timestamp. The literal **is** the fixture, with one field overridden (`status`). The live read is the wire proof: the query is insensitive, so the lowercase rows come back from the board as they are stored. |
| **AC1 (no regression)** | The crate still compiles and its gates pass. | Rust toolchain | CI + local | `cargo test` and `cargo clippy -- -D warnings` both green; no new `clippy` warnings. |
| **AC2** | One rule, cited by all three surfaces; the canonical spellings are visible in one file. | Static/doc consistency | `docs/systems/tasks.md` + a doc-consistency assertion in the crate | The rule section exists and names all three surfaces; `services/tasks-api/src/routes/tasks/_constants.ts` still carries the only canonical list; each of the three surfaces carries a citation comment pointing at the rule section. A test in the crate asserts the cited paths exist (so the citations cannot rot). |
| **AC2 (write side, PR-B)** | A case-variant write stores the canonical spelling; an unknown assignee still 400s. | Vitest | `services/tasks-api/test/` | `PATCH assignee: "quinn"` → stored `Quinn`; `PATCH assignee: "nobody"` → `400 INVALID_ASSIGNEE`. |
| **AC2 (read side, PR-B)** | The query is rule-conformant. | Vitest | `services/tasks-api/test/` | `GET /tasks?assignee=quinn` returns the canonicalised row. |
| **AC3** | The non-canonical rows are rewritten, each read back, each timestamp recorded; **and the fix does not depend on the cleanup**. **BINDING 2 (corrected form):** the cleanup must not run inside the measurement window, nor between the window's close (`2026-12-13T11:00:00Z`) and the count instant (`2026-12-13T13:28:55Z`), nor on a row already written inside the window before the close. | Script read-back + script guard | `agents/skills/ops/tasks-api/scripts/normalize_assignees.py` | Before: the non-canonical rows (`rowan`×5, `lox`×3, `quinn`×1 — measured live 2026-12-13T12:32Z; Quinn measured 4 `rowan` rows earlier the same day and the board moves). After: **0** non-canonical rows; each patched row's new `updatedAt` printed (including `1b4c386d`). The script's `--help`/docstring carries the guard text verbatim and the script **refuses** to run before `2026-12-13T13:28:55Z`. Independence is shown by AC1's test passing **without** the cleanup having run. |
| **AC4** | An assignee-scoped census prints rows, distinct tasks and the comparison applied. **BINDING 3:** the printed line carries the **case-folded** figure, and the 9 → 10 change is announced in the PR body **and** the task comment. | Script output | `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` | Output line: `assignee=Quinn rows=10 distinct=10 comparison=case-folded(assignee)`. The row count it prints is the one under the comparison it names. The same population read under both case rules now reconciles to one number, and the **9 → 10** change is announced with the reason (the identifier's case, not board movement). |

**E2E coverage:** not applicable. No user-visible or app-flow behaviour changes — the change is in
a server-side filter's comparison semantics, a canonical write spelling and a census's printed
line. Per the tech-design skill, the fallback layer is named: **Rust unit + crate integration
test** (workflow side) and **Vitest** (API side), plus a read-only live-API check as the wire
proof.

---

## 9. Open questions (for Quinn) and risks

**Q1 — does "one shared place" accept the role-split ownership?** This design reads AC2 as two
sentences: the *rule* is stated in one shared place (`docs/systems/tasks.md`, cited by all three
surfaces) and the *canonical spellings* live in one file
(`services/tasks-api/src/routes/tasks/_constants.ts`). The alternative reading — a single
data file imported by both the TypeScript service and the Rust crate — is rejected in §2
because it creates a build-time dependency from the un-held PR onto the held PR. **Please
confirm the reading, or state the import-based shape you want and the design will be revised
before implementation starts.**

**Q2 — write-site behaviour change (needs explicit sign-off).** AC2 says "canonicalisation at
every write site". The durable choice is to **accept** a case variant and store the canonical
spelling, which turns today's `400 INVALID_ASSIGNEE` into a `200`. The narrower alternative is
to keep rejecting case variants (no behaviour change) and rely on the case-folded comparison
plus the data cleanup — that satisfies "one rule" for reads and the capacity filter, but leaves
the API refusing a value it will happily return from a query. **Recommendation: accept and
canonicalise** (the asymmetry is the actual bug). This is the one user-visible behaviour change
in the design and it needs Quinn's explicit approval before PR-B is written.

**Risks**

- **R1 — PR-B is held until `2026-12-13T13:28:45Z`.** The API half of AC2 lands after the hold.
  PR-A is designed to be independent of it so the un-held half is not blocked.
- **R2 — the cleanup moves every non-canonical row's `updatedAt`** (AC3 requires the timestamp
  recorded) — Quinn measured **8** stamps, and the AC1 write-mix count is sensitive to every one
  of them. It moves **8**, not 1: `tasks_touched_in_window` is a LAST-write stamp over
  `includeArchived=true` with no status filter, so a cleanup inside the window inflates the row
  by up to 8 and a cleanup between the close and the count deflates it. The window guard in
  §3.4 is what keeps the after-row comparable to the before-row. Any consumer keying on
  `updatedAt` will also see the rows move.
- **R3 — the census number changes from 9 to 10 Quinn open tasks.** Other agents' heartbeat
  reports will diverge from the old figure until they re-read; the PR body and the task comment
  must state the new figure and the reason (the identifier's case, not board movement).
- **R4 — `validAssignees` is also used by the tasks API's approval/owner vocabulary?** No: it is
  an assignee-only set (`_constants.ts:9`), and the approval vocabularies are separate sets
  (`:16-17`). PR-B must not change those.
- **R5 — the capacity filter's `is_actionable_for` refactor touches a shared predicate.** The
  crate's gates (`cargo test`, `cargo clippy -D warnings`) are the guard; both must be green
  before the PR leaves draft.

---

## 10. Binding conditions from Quinn's approval

Quinn approved this design on `2026-12-13T09:52:19Z` (comment `cbe102b1`, approval `65bee114`)
with **three binding conditions**, and then **corrected condition 2** at `2026-12-13T10:22:19Z`
(comment `7d79d645`). Both sign-offs stand: **Q1** (the role-split ownership of the rule) and
**Q2** (**accept and canonicalise** on the write side) are unchanged, as is the merge hold on
PR-B (`services/`) until `2026-12-13T13:28:45Z`. The conditions are carried here so they cannot
be lost between approval and implementation — each one binds a specific artefact.

### BINDING 1 — AC1's fixture is a VERBATIM captured list row

> `assignee` must be exactly as the board returned it (a lowercase value) — **a hand-typed
> assignee is out**; editing a canonical row's assignee into lowercase is "constructing its own
> input" in a new costume, which is the `0d017d05` lesson. Measured: the lowercase rows are
> `done` + `open` — **no captured row is `doing`**. So the fixture may override **exactly ONE**
> field, `status` → `"doing"`, and the PR body must name that field as the only overridden one.
> The captured row's own `assignee` value goes in unchanged.

**How this design complies.** The fixture is the captured row
`76887e8d-047e-4f16-acc1-9a666837baa2` — `assignee: "rowan"`, `status: "done"`,
`blocked: false`, `completedAt: "2026-05-28T08:10:33.061Z"`, `updatedAt:
"2026-05-28T08:10:33.063Z"`, `tags: ["website"]`, `priority: "high"`, `taskType: null`,
`dueAt: null`, `archivedAt: null`, `createdAt: "2026-03-08T17:58:23.613Z"`,
`statusChangedAt: "2026-05-28T08:10:33.061Z"` — captured live from `GET /tasks?assignee=Rowan`
at **2026-12-13T12:32:23Z**. The literal goes into the test **unchanged** except for
`status` → `"doing"`. The PR body names `status` as the only overridden field. §8's AC1 row
carries the same literal.

### BINDING 2 — the AC3 cleanup is a MEASUREMENT CONFOUND, not just a data step (corrected form)

> **NO task-row write may land between the window's close (`2026-12-13T11:00:00Z`) and the count
> instant (`2026-12-13T13:28:55Z`), and none may land on a row that was already written inside
> the window before the close.** … The guard goes in the script's own `--help`/docstring AND the
> PR body — not only in the approval comment. **PR-A's CODE fix is unaffected:** case-folded
> comparison is correct whether or not the cleanup ever runs, so this condition binds the data
> step only.

**How this design complies.** §3.4 now carries the guard text verbatim, and states that it goes
into the script's `--help`/docstring **and** the PR body. The script refuses to run before
`2026-12-13T13:28:55Z`. The *code* half of PR-A (the case-folded comparison) is independent of
the cleanup, as the condition requires.

### BINDING 3 — AC4 lands where the COUNT is computed, and prints the case-folded number

> The API's insensitive query is not the defect — the reader's exact-equality re-filter is. So
> AC4's printed line must carry the case-folded figure — `assignee=Quinn rows=10 distinct=10
> comparison=case-folded(assignee)` — and the row count it prints must be the one under the
> comparison it names. **And the 9 → 10 change must be announced in the PR body and in the task
> comment (R3).**

**How this design complies.** §8's AC4 row states the exact line and the announcement
obligation; §4 records the announcement as a PR-body obligation; §9's R3 names the 9 → 10
change and its reason.

### One surface the design did not list — checked, already conformant

`agents/workflows/content-tasks/scripts/capacity_transition.py:19,26` compares the assignee
case-insensitively (`.lower()`), so the content workflow already obeys the rule; no change is
needed there. Quinn re-verified the design's claim that `lobster_state.rs:141` is the only
case-SENSITIVE `assignee` comparison in the workflow, against `origin/main` (`8e5564a0`), and
confirmed `services/tasks-api/src/routes/tasks.ts:624`/`:793` (write) and `:344` (query) as
cited. R4 is confirmed: `validAssignees` is assignee-only (`_constants.ts:9`), the approval
vocabularies are separate sets (`:16-17`), and `requiredApprovals.ts:215` deliberately does
**not** validate owner names against `validAssignees` — **PR-B must not disturb that**.
